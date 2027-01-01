import {
  BadRequestException,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
  ServiceUnavailableException,
} from "@nestjs/common";
import { Prisma } from "@tokusatsu/db";
import { createHash } from "node:crypto";
import { Redis } from "ioredis";
import { PrismaService } from "../prisma.service.js";
import {
  buildRuntimeBaselineSummary,
  buildUsageFunnel24h,
} from "./ai-baseline.js";
import { evaluateExternalEgress } from "./ai-egress-guard.js";
import {
  GlobalAiAdmissionController,
  type AdmissionRedisClient,
  type GlobalAdmissionLease,
} from "./ai-global-admission.js";
import { readAiOpsSwitches } from "./ai-ops-switches.js";
import { extractSingleJsonObject } from "./ai-quality-contract.js";
import {
  AccountQuotaLedger,
  classify429Response,
  extractActualUsageTokens,
  parseUpstreamQuotaHeaders,
  utcDayKey,
  type UpstreamQuotaHeaders,
} from "./ai-quota-ledger.js";
import {
  computeDualAiDashboards,
  formatAiPrometheusMetrics,
  type SprintTaskInventorySlice,
} from "@tokusatsu/shared";
import {
  conservativeTextTokenReservation,
  evaluateMegaseekSprintAllowance,
  forecastMegaseekCapacity,
  megaseekResourcePolicy,
  megaseekSprintPolicy,
  normalizeAiRequest,
  type AiPurpose,
} from "./megaseek.policy.js";
import {
  conservativeTokenReservation,
  zhipuResourcePolicy,
} from "./zhipu.policy.js";
import {
  MEGASEEK_ADMISSION_CLEAN_SUCCESSES_PER_STEP,
  MEGASEEK_ADMISSION_CLEAN_WINDOW_MS,
  MEGASEEK_GATEWAY_EXECUTION_HEADROOM_MS,
  MEGASEEK_GATEWAY_QUEUE_BUDGET_MS,
  MEGASEEK_GATEWAY_REALTIME_QUEUE_BUDGET_MS,
  MEGASEEK_GATEWAY_TOTAL_DEADLINE_CEILING_MS,
} from "./ai-config.js";
import {
  AI_ROUTE_REVISION,
  MEGASEEK_BACKGROUND_MAX_CONCURRENCY,
  MEGASEEK_BACKGROUND_RPM_LIMIT,
  MEGASEEK_DEGRADED_BACKGROUND_MAX_CONCURRENCY,
  MEGASEEK_DEGRADED_BACKGROUND_RPM_LIMIT,
  MEGASEEK_HARD_RPM_LIMIT,
  MEGASEEK_IDLE_REALTIME_RESERVE,
  MEGASEEK_IDLE_TOTAL_RPM_LIMIT,
  MEGASEEK_MAX_CONCURRENCY,
  MEGASEEK_REALTIME_IDLE_WINDOW_MS,
  MEGASEEK_RPM_LIMIT,
  candidatesForTask,
  isAiProvider,
  modelAcceptsImages,
  modelRole,
  modelStateKey,
  primaryProvider,
  providerOrder,
  routeUsesLiveCatalogue,
  type AiCostPolicy,
  type AiDataClass,
  type AiProvider,
  type AiTask,
} from "./ai-router.js";
import {
  configuredProviderRuntimes,
  providerConfigurationStatuses,
  type ProviderRuntime,
} from "./ai-provider-registry.js";
import {
  isSafeExternalImageUrl,
} from "./ai-sdk-model.client.js";
import {
  computeRecommendationTelemetryBaseline,
  type RecommendationTelemetryRow,
} from "../collaboration/telemetry-baseline.js";
import {
  responseSchemaIdentity,
  responseSchemaIdentityHash,
  type ResponseSchema,
  type ResponseSchemaIssue,
  type ResponseValidationResult,
} from "./ai-response-schema.js";

export type AiMessage = {
  role: "system" | "user" | "assistant";
  content: string;
};

export type AiRequestPriority = "realtime" | "high" | "background";

export type AiGatewayRequest<
  T extends Record<string, unknown> = Record<string, unknown>,
> = {
  task: AiTask;
  purpose?: AiPurpose;
  priority?: AiRequestPriority;
  messages: AiMessage[];
  maxTokens: number;
  responseSchema: ResponseSchema<T>;
  temperature?: number;
  imageUrls?: string[];
  itemId?: string;
  sellerId?: string;
  dataClass?: AiDataClass;
  costPolicy?: AiCostPolicy;
  cacheTtlMs?: number;
  bypassCache?: boolean;
  /** Optional per-request model timeout override (clamped to task/background ceiling). */
  timeoutMs?: number;
  /** R13: Optional queue/admission wait budget override (kept separate from execution budget). */
  queueBudgetMs?: number;
  /** R13: Optional execution phase budget override (refreshed on upstream dispatch). */
  executionBudgetMs?: number;
  /** R13: Optional pre-dispatch estimated upstream execution duration for long-tail budget sizing. */
  estimatedExecutionMs?: number;
};

export function resolveRequestPriority(
  request: Pick<AiGatewayRequest, "task" | "priority">,
): AiRequestPriority {
  if (request.priority) return request.priority;
  if (
    request.task === "assistant_chat" ||
    request.task === "complex_analysis" ||
    request.task === "translation"
  )
    return "realtime";
  if (
    request.task === "seller_analysis" ||
    request.task === "bundle_negotiation" ||
    request.task === "market_analysis"
  )
    return "high";
  return "background";
}

export type AiGatewayResult<T> = {
  data: T;
  provider: AiProvider;
  model: string;
  requestedModel: string;
  runId: string;
  cached: boolean;
  fallbackUsed: boolean;
  confidence: number | null;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
  };
  timing?: {
    admissionWaitMs: number;
    upstreamMs: number;
    queueWaitBudgetMs?: number;
    executionBudgetMs?: number;
    executionDeadlineRefreshed?: boolean;
  };
};

export type GatewayDeadlineBudget = {
  splitEnabled: boolean;
  queueWaitBudgetMs: number;
  executionBudgetMs: number;
  executionHeadroomMs: number;
  totalBudgetMs: number;
};

export type DeadlineBudgetKindKey =
  | "backfill"
  | "deep_analysis"
  | "duplicate_detection"
  | "market_content"
  | "other";

export type DeadlineBudgetKindStats15m = {
  samples15m: number;
  queueDeadlineTimeouts15m: number;
  executionDeadlineTimeouts15m: number;
  avgQueueWaitMs: number | null;
  p95QueueWaitMs: number | null;
  maxQueueWaitMs: number | null;
  avgExecutionUsedMs: number | null;
};

export type GatewayDeadlineBudgetStats15m = {
  windowSeconds: number;
  splitEnabled: boolean;
  defaultQueueWaitBudgetMs: number;
  realtimeQueueWaitBudgetMs: number;
  executionHeadroomMs: number;
  totalDeadlineCeilingMs: number;
  samples15m: number;
  refreshedExecutionDeadlines15m: number;
  queueDeadlineTimeouts15m: number;
  executionDeadlineTimeouts15m: number;
  avgQueueWaitMs: number | null;
  p95QueueWaitMs: number | null;
  maxQueueWaitMs: number | null;
  avgExecutionBudgetMs: number | null;
  avgExecutionUsedMs: number | null;
  avgExecutionBudgetUtilization: number | null;
  byKind: Record<DeadlineBudgetKindKey, DeadlineBudgetKindStats15m>;
};

const DEADLINE_BUDGET_KIND_KEYS: readonly DeadlineBudgetKindKey[] = [
  "backfill",
  "deep_analysis",
  "duplicate_detection",
  "market_content",
  "other",
];

function deadlineBudgetKindForTask(task?: AiTask): DeadlineBudgetKindKey {
  if (task === "classification" || task === "translation") return "backfill";
  if (task === "bulk_filter") return "deep_analysis";
  if (task === "cross_validation") return "duplicate_detection";
  if (task === "market_analysis") return "market_content";
  return "other";
}

const DEADLINE_BUDGET_WINDOW_MS = 15 * 60_000;
const MAX_DEADLINE_BUDGET_EVENTS = 1_000;

function parseBoundedMs(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(parsed)));
}

/**
 * R13: Splits the gateway deadline into separate queue/admission wait budget and
 * execution budget so queueing/cooldown wait does not starve execution time.
 * Roll back via AI_DEADLINE_BUDGET_SPLIT_ENABLED=false to restore legacy combined
 * deadline behavior.
 */
export function resolveGatewayDeadlineBudget(params: {
  task: AiTask;
  priority: AiRequestPriority;
  gatewayDeadlineMs: number;
  timeoutMs?: number;
  queueBudgetMs?: number;
  executionBudgetMs?: number;
  estimatedExecutionMs?: number;
  env?: Record<string, string | undefined>;
}): GatewayDeadlineBudget {
  const env = params.env ?? process.env;
  const switches = readAiOpsSwitches(env);
  const splitEnabled = switches.deadlineBudgetSplitEnabled;
  const baseExecutionMs = resolveModelTimeoutMs(
    params.task,
    params.executionBudgetMs ?? params.timeoutMs,
    env,
  );
  const isBackgroundTask =
    params.task === "translation" ||
    params.task === "classification" ||
    params.task === "bulk_filter" ||
    params.task === "cross_validation" ||
    params.task === "market_analysis";
  const executionCeilingMs = isBackgroundTask
    ? backgroundModelTimeoutCeilingMs(env)
    : 30_000;

  let executionBudgetMs = baseExecutionMs;
  if (
    splitEnabled &&
    params.priority === "background" &&
    typeof params.estimatedExecutionMs === "number" &&
    Number.isFinite(params.estimatedExecutionMs) &&
    params.estimatedExecutionMs > 0
  ) {
    // Give long-tail batches sufficient execution budget (1.35x estimate, clamped
    // to background ceiling) so slow valid generations are not cut off mid-flight.
    const estimatedNeed = Math.ceil(params.estimatedExecutionMs * 1.35);
    executionBudgetMs = Math.max(
      baseExecutionMs,
      Math.min(executionCeilingMs, estimatedNeed),
    );
  }

  if (!splitEnabled) {
    return {
      splitEnabled: false,
      queueWaitBudgetMs: params.gatewayDeadlineMs,
      executionBudgetMs,
      executionHeadroomMs: 0,
      totalBudgetMs: params.gatewayDeadlineMs,
    };
  }

  const defaultQueueBudgetMs =
    params.priority === "background"
      ? parseBoundedMs(
          env.AI_GATEWAY_QUEUE_BUDGET_MS,
          MEGASEEK_GATEWAY_QUEUE_BUDGET_MS,
          5_000,
          210_000,
        )
      : parseBoundedMs(
          env.AI_GATEWAY_REALTIME_QUEUE_BUDGET_MS,
          MEGASEEK_GATEWAY_REALTIME_QUEUE_BUDGET_MS,
          2_000,
          60_000,
        );
  const requestedQueueMs =
    typeof params.queueBudgetMs === "number" &&
    Number.isFinite(params.queueBudgetMs)
      ? Math.max(2_000, Math.min(210_000, Math.floor(params.queueBudgetMs)))
      : defaultQueueBudgetMs;
  const executionHeadroomMs = parseBoundedMs(
    env.AI_GATEWAY_EXECUTION_HEADROOM_MS,
    MEGASEEK_GATEWAY_EXECUTION_HEADROOM_MS,
    0,
    30_000,
  );
  const totalDeadlineCeilingMs = parseBoundedMs(
    env.AI_GATEWAY_TOTAL_DEADLINE_CEILING_MS,
    MEGASEEK_GATEWAY_TOTAL_DEADLINE_CEILING_MS,
    60_000,
    345_000,
  );

  // Respect explicitly tightened AI_GATEWAY_DEADLINE_MS (<120s) for tests or strict SLAs.
  const explicitlyTightened =
    env.AI_GATEWAY_DEADLINE_MS !== undefined &&
    params.gatewayDeadlineMs < 120_000;

  if (params.priority === "background" && !explicitlyTightened) {
    const combined =
      requestedQueueMs + executionBudgetMs + executionHeadroomMs;
    const totalBudgetMs = Math.min(
      totalDeadlineCeilingMs,
      Math.max(params.gatewayDeadlineMs, combined),
    );
    const queueWaitBudgetMs = Math.min(
      requestedQueueMs,
      Math.max(5_000, totalBudgetMs - executionBudgetMs),
    );
    return {
      splitEnabled: true,
      queueWaitBudgetMs,
      executionBudgetMs,
      executionHeadroomMs,
      totalBudgetMs,
    };
  }

  const totalBudgetMs = params.gatewayDeadlineMs;
  const queueWaitBudgetMs = Math.min(
    requestedQueueMs,
    Math.max(1_000, Math.floor(totalBudgetMs * 0.4)),
  );
  return {
    splitEnabled: true,
    queueWaitBudgetMs,
    executionBudgetMs: Math.min(
      executionBudgetMs,
      Math.max(5_000, totalBudgetMs),
    ),
    executionHeadroomMs: Math.min(
      executionHeadroomMs,
      Math.max(0, totalBudgetMs - queueWaitBudgetMs),
    ),
    totalBudgetMs,
  };
}

export function backgroundModelTimeoutCeilingMs(
  env: Record<string, string | undefined> = process.env,
) {
  const configured = Number(
    env.AI_BACKGROUND_MODEL_TIMEOUT_CEILING_MS ?? 180_000,
  );
  return Math.max(
    60_000,
    Math.min(
      Number.isFinite(configured) ? Math.floor(configured) : 180_000,
      240_000,
    ),
  );
}

export function modelTimeoutForTask(task: AiTask) {
  const translationOnly = task === "translation";
  const batchAnalysis =
    task === "classification" ||
    task === "bulk_filter" ||
    task === "cross_validation" ||
    task === "market_analysis";
  const background = translationOnly || batchAnalysis;
  const legacyTimeout = Number(process.env.AI_TIMEOUT_MS ?? 30_000);
  const defaultBg = batchAnalysis ? 90_000 : 45_000;
  const configured = Number(
    background
      ? (process.env.AI_BACKGROUND_MODEL_TIMEOUT_MS ?? defaultBg)
      : (process.env.AI_MODEL_TIMEOUT_MS ?? legacyTimeout),
  );
  const fallback = background ? defaultBg : 30_000;
  const ceiling = background ? backgroundModelTimeoutCeilingMs() : 30_000;
  return Math.max(
    5_000,
    Math.min(Number.isFinite(configured) ? configured : fallback, ceiling),
  );
}

/**
 * Resolves effective per-attempt model timeout with optional per-tier override
 * (e.g. 120s short / 150s medium & dup / 180s heavy enrichment) while always
 * enforcing the realtime 30s or background timeout ceiling.
 */
export function resolveModelTimeoutMs(
  task: AiTask,
  requestedTimeoutMs?: number,
  env: Record<string, string | undefined> = process.env,
) {
  if (
    typeof requestedTimeoutMs !== "number" ||
    !Number.isFinite(requestedTimeoutMs)
  ) {
    return modelTimeoutForTask(task);
  }
  const background =
    task === "translation" ||
    task === "classification" ||
    task === "bulk_filter" ||
    task === "cross_validation" ||
    task === "market_analysis";
  const ceiling = background ? backgroundModelTimeoutCeilingMs(env) : 30_000;
  return Math.max(5_000, Math.min(Math.floor(requestedTimeoutMs), ceiling));
}

const NON_BILLED_FAILURE_CODES = new Set([
  "RATE_LIMIT",
  "INSUFFICIENT_QUOTA",
  "UNKNOWN_RATE_LIMIT",
  "AUTH",
  "CREDITS",
  "MODEL_NOT_AVAILABLE",
  "MODEL_CAPABILITY",
  "AI_GATEWAY_DATA_POLICY_BLOCKED",
  "AI_ADMISSION_REDIS_UNAVAILABLE",
  "QUOTA_BACKGROUND_STOPPED",
  "QUOTA_BACKGROUND_DEGRADED",
  "FREE_QUOTA_BUDGET",
  "FREE_RESOURCE_EXPIRED",
  "CREDENTIAL_COOLDOWN",
  "CATALOGUE_UNAVAILABLE",
  "HTTP_400",
  "HTTP_404",
  "HTTP_405",
  "HTTP_413",
  "HTTP_422",
]);

/**
 * Computes a realistic bounded uncertain token hold when an upstream request
 * was dispatched to MegaSeek and timed out / errored without returning usage.
 * Distinguishes ASCII JSON (~0.35 tok/char) from CJK/non-ASCII (~1.0 tok/char)
 * to avoid both UTF-8 3x inflation and ASCII 2x over-counting while bounding
 * partial output for aborted timeouts.
 */
export function estimatedUncertainTokenHold(
  messages: ReadonlyArray<{ content: string }>,
  maxTokens: number,
  fallbackReservation: number,
): number {
  let asciiChars = 0;
  let nonAsciiChars = 0;
  for (const msg of messages) {
    if (typeof msg.content !== "string") continue;
    for (let i = 0; i < msg.content.length; i += 1) {
      if (msg.content.charCodeAt(i) <= 0x7f) asciiChars += 1;
      else nonAsciiChars += 1;
    }
  }
  const inputBound = Math.ceil(asciiChars * 0.35 + nonAsciiChars * 1.0);
  const partialOutputBound = Math.min(
    4_096,
    Math.max(512, Math.ceil(Math.max(0, maxTokens) * 0.35)),
  );
  const estimated = inputBound + partialOutputBound + 256;
  return Math.max(1, Math.min(Math.max(1, Math.ceil(fallbackReservation)), estimated));
}

export function uncertainReconcilePolicy(
  env: Record<string, string | undefined> = process.env,
) {
  const rawAfterMs = Number(env.AI_UNCERTAIN_SETTLE_AFTER_MS ?? 600_000);
  const settleAfterMs = Math.max(
    60_000,
    Math.min(
      Number.isFinite(rawAfterMs) ? Math.floor(rawAfterMs) : 600_000,
      3_600_000,
    ),
  );
  const rawRatio = Number(env.AI_UNCERTAIN_TIMEOUT_SETTLE_RATIO ?? 0.35);
  const timeoutSettleRatio = Number.isFinite(rawRatio)
    ? Math.max(0, Math.min(1, rawRatio))
    : 0.35;
  return { settleAfterMs, timeoutSettleRatio };
}

function isZhipuFreeResourceExpired(now = new Date()): boolean {
  const policy = zhipuResourcePolicy();
  return (
    !Number.isFinite(policy.expiresAt.getTime()) ||
    policy.expiresAt <= now ||
    !policy.tokenLimit ||
    !policy.dailyTokenLimit
  );
}

type ChatPayload = {
  model?: string;
  provider?: string;
  choices?: Array<{
    finish_reason?: string | null;
    message?: {
      content?: unknown;
      reasoning?: unknown;
      reasoning_content?: unknown;
    };
  }>;
  output_text?: unknown;
  usage?: {
    total_tokens?: number;
    prompt_tokens?: number;
    completion_tokens?: number;
  };
  __upstreamHeaders?: UpstreamQuotaHeaders;
  __timing?: {
    admissionWaitMs: number;
    upstreamMs: number;
    queueWaitBudgetMs?: number;
    executionBudgetMs?: number;
    executionDeadlineRefreshed?: boolean;
  };
};

type AttemptError = {
  provider: AiProvider;
  model: string;
  attempt: number;
  code: string;
  message?: string;
};

export type ProviderCatalogueEvidence =
  | "live_catalogue"
  | "configured_fallback"
  | "operator_static_route"
  | "catalogue_unavailable";

export type ProviderCatalogueSnapshot = {
  provider: AiProvider;
  models: Set<string> | undefined;
  evidence: ProviderCatalogueEvidence;
};

type CatalogueCache = {
  expiresAt: number;
  models?: Set<string>;
  evidence: ProviderCatalogueEvidence;
};

type CredentialCooldown = {
  code: string;
  until: number;
};

type RateMetadata = {
  cooldownUntil?: Date;
  quotaResetAt?: Date;
  remainingRequests?: number;
  remainingTokens?: number;
};

type CooldownState = {
  cooldownUntil?: Date | null;
  lastErrorCode?: string | null;
};

type ProviderSlotWaiter = {
  priority: AiRequestPriority;
  quotaState: GatewayQuotaState;
  timer: ReturnType<typeof setTimeout>;
  resolve: (release: () => void) => void;
  reject: (error: ModelCallError) => void;
};

type ProviderConcurrencyGate = {
  active: number;
  activeBackground: number;
  waiters: ProviderSlotWaiter[];
};

export type GatewayQuotaState = "normal" | "degraded" | "stopped";

export type GatewayTokenBucketOptions = {
  idleBorrowEnabled?: boolean;
  realtimeIdleWindowMs?: number;
  idleRealtimeReserve?: number;
  degradedBackgroundCapacity?: number;
  hardRpmLimit?: number;
};

export function resolveDailyQuotaState(
  todayUsed: number,
  dailyTokenLimit: number,
  degradeRatio: number,
  stopRatio: number,
): GatewayQuotaState {
  if (dailyTokenLimit <= 0) return "stopped";
  const ratio = todayUsed / dailyTokenLimit;
  if (ratio >= stopRatio) return "stopped";
  if (ratio >= degradeRatio) return "degraded";
  return "normal";
}

export function projectDailyTokenUsage(
  todayTokens: number,
  now = new Date(),
  recentHourTokens?: number,
) {
  const dayStartMs = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  );
  const elapsedMs = Math.max(60_000, now.getTime() - dayStartMs);
  const remainingMs = Math.max(0, 86_400_000 - elapsedMs);
  if (
    typeof recentHourTokens === "number" &&
    Number.isFinite(recentHourTokens) &&
    recentHourTokens > 0
  ) {
    const recentRatePerMs = recentHourTokens / 3_600_000;
    return Math.round(todayTokens + recentRatePerMs * remainingMs);
  }
  return Math.round((todayTokens / elapsedMs) * 86_400_000);
}

/**
 * Idle-aware dual token bucket + rolling-window hard-cap guard for gateway RPM pacing:
 * - Standard mode (idleBorrowEnabled=false): total budget 9 req/min, background 7 req/min,
 *   reserving 2 req/min for realtime traffic.
 * - Idle-borrowing mode (idleBorrowEnabled=true, used for MegaSeek max utilization):
 *   - Hard rolling 60s window limit is 10 req/min (matches upstream hard cap).
 *   - Background/filler never exceeds 9 req/min in any rolling 60s window AND always
 *     leaves `idleRealtimeReserve` (1 token + 1 rolling slot) for instant realtime dispatch.
 *   - The moment a realtime request arrives, idle-borrowing pauses for `realtimeIdleWindowMs`
 *     (30s) and background reverts to 7 req/min.
 *   - At 80%..95% daily quota (`degraded`), idle-borrowing disables and background throttles
 *     down to `degradedBackgroundCapacity` (3 req/min).
 *   - At >=95% daily quota (`stopped`), background requests are stopped (realtime unaffected).
 */
export class GatewayTokenBucket {
  private totalTokens: number;
  private backgroundTokens: number;
  private degradedBackgroundTokens: number;
  private lastRefillAt: number;
  private lastRealtimeAt = Number.NEGATIVE_INFINITY;
  private readonly recentDispatches: Array<{
    at: number;
    priority: AiRequestPriority;
  }> = [];
  private readonly totalRefillPerMs: number;
  private readonly backgroundRefillPerMs: number;
  private readonly degradedBackgroundRefillPerMs: number;
  readonly idleBorrowEnabled: boolean;
  readonly realtimeIdleWindowMs: number;
  readonly idleRealtimeReserve: number;
  readonly degradedBackgroundCapacity: number;
  readonly hardRpmLimit: number;

  constructor(
    readonly totalCapacity = MEGASEEK_RPM_LIMIT,
    readonly backgroundCapacity = MEGASEEK_BACKGROUND_RPM_LIMIT,
    readonly windowMs = 60_000,
    now = Date.now(),
    options: GatewayTokenBucketOptions = {},
  ) {
    this.totalTokens = totalCapacity;
    this.backgroundTokens = Math.min(backgroundCapacity, totalCapacity);
    this.degradedBackgroundCapacity = Math.max(
      1,
      Math.min(
        options.degradedBackgroundCapacity ??
          MEGASEEK_DEGRADED_BACKGROUND_RPM_LIMIT,
        this.backgroundTokens,
      ),
    );
    this.degradedBackgroundTokens = this.degradedBackgroundCapacity;
    this.lastRefillAt = now;
    this.totalRefillPerMs = totalCapacity / windowMs;
    this.backgroundRefillPerMs = this.backgroundTokens / windowMs;
    this.degradedBackgroundRefillPerMs =
      this.degradedBackgroundCapacity / windowMs;
    this.idleBorrowEnabled = options.idleBorrowEnabled === true;
    this.realtimeIdleWindowMs =
      options.realtimeIdleWindowMs ?? MEGASEEK_REALTIME_IDLE_WINDOW_MS;
    this.idleRealtimeReserve = Math.max(
      0,
      options.idleRealtimeReserve ?? MEGASEEK_IDLE_REALTIME_RESERVE,
    );
    this.hardRpmLimit = Math.max(
      Math.ceil(totalCapacity),
      Math.floor(options.hardRpmLimit ?? Math.ceil(totalCapacity)),
    );
  }

  private pruneAndRefill(now: number) {
    const cutoff = now - this.windowMs;
    while (
      this.recentDispatches.length > 0 &&
      this.recentDispatches[0]!.at <= cutoff
    ) {
      this.recentDispatches.shift();
    }
    const elapsed = Math.max(0, now - this.lastRefillAt);
    if (elapsed === 0) return;
    this.totalTokens = Math.min(
      this.totalCapacity,
      this.totalTokens + elapsed * this.totalRefillPerMs,
    );
    this.backgroundTokens = Math.min(
      Math.min(this.backgroundCapacity, this.totalCapacity),
      this.backgroundTokens + elapsed * this.backgroundRefillPerMs,
    );
    this.degradedBackgroundTokens = Math.min(
      this.degradedBackgroundCapacity,
      this.degradedBackgroundTokens +
        elapsed * this.degradedBackgroundRefillPerMs,
    );
    this.lastRefillAt = now;
  }

  private rollingWaitMs(
    limit: number,
    now: number,
    filter?: (entry: { at: number; priority: AiRequestPriority }) => boolean,
  ) {
    const matching = filter
      ? this.recentDispatches.filter(filter)
      : this.recentDispatches;
    if (matching.length < limit) return 0;
    const oldestRelevant = matching[matching.length - limit]!;
    return Math.max(1, oldestRelevant.at + this.windowMs - now);
  }

  isIdleBorrowActive(
    now = Date.now(),
    quotaState: GatewayQuotaState = "normal",
  ) {
    return (
      this.idleBorrowEnabled &&
      quotaState === "normal" &&
      now - this.lastRealtimeAt >= this.realtimeIdleWindowMs
    );
  }

  tryAcquire(
    priority: AiRequestPriority,
    now = Date.now(),
    quotaState: GatewayQuotaState = "normal",
  ): { acquired: true } | { acquired: false; waitMs: number } {
    this.pruneAndRefill(now);

    if (priority === "realtime") {
      const waitWindow = this.rollingWaitMs(this.hardRpmLimit, now);
      if (this.totalTokens >= 1 && waitWindow === 0) {
        this.totalTokens -= 1;
        this.lastRealtimeAt = now;
        this.recentDispatches.push({ at: now, priority });
        return { acquired: true };
      }
      const waitToken =
        this.totalTokens >= 1
          ? 0
          : Math.ceil((1 - this.totalTokens) / this.totalRefillPerMs);
      return { acquired: false, waitMs: Math.max(1, waitToken, waitWindow) };
    }

    if (priority === "background" && quotaState === "stopped") {
      return { acquired: false, waitMs: this.windowMs };
    }

    if (priority === "background" && quotaState === "degraded") {
      const totalCeiling = Math.max(1, this.hardRpmLimit - 1);
      const waitTotalWindow = this.rollingWaitMs(totalCeiling, now);
      const waitBgWindow = this.rollingWaitMs(
        this.degradedBackgroundCapacity,
        now,
        (entry) => entry.priority === "background",
      );
      if (
        this.totalTokens >= 1 &&
        this.degradedBackgroundTokens >= 1 &&
        waitTotalWindow === 0 &&
        waitBgWindow === 0
      ) {
        this.totalTokens -= 1;
        this.backgroundTokens = Math.max(0, this.backgroundTokens - 1);
        this.degradedBackgroundTokens -= 1;
        this.recentDispatches.push({ at: now, priority });
        return { acquired: true };
      }
      const waitTotal =
        this.totalTokens >= 1
          ? 0
          : Math.ceil((1 - this.totalTokens) / this.totalRefillPerMs);
      const waitDegraded =
        this.degradedBackgroundTokens >= 1
          ? 0
          : Math.ceil(
              (1 - this.degradedBackgroundTokens) /
                this.degradedBackgroundRefillPerMs,
            );
      return {
        acquired: false,
        waitMs: Math.max(
          1,
          waitTotal,
          waitDegraded,
          waitTotalWindow,
          waitBgWindow,
        ),
      };
    }

    if (
      priority === "background" &&
      this.isIdleBorrowActive(now, quotaState)
    ) {
      // Idle borrowing: allow background to use spare capacity up to
      // (hardRpmLimit - 1) req/min while always keeping idleRealtimeReserve
      // tokens + 1 rolling slot ready for an immediate realtime request.
      const bgRollingLimit = Math.max(
        1,
        Math.min(Math.floor(this.totalCapacity), this.hardRpmLimit - 1),
      );
      const requiredTotal = 1 + this.idleRealtimeReserve;
      const waitWindow = this.rollingWaitMs(bgRollingLimit, now);
      if (this.totalTokens >= requiredTotal && waitWindow === 0) {
        this.totalTokens -= 1;
        this.backgroundTokens = Math.max(0, this.backgroundTokens - 1);
        this.degradedBackgroundTokens = Math.max(
          0,
          this.degradedBackgroundTokens - 1,
        );
        this.recentDispatches.push({ at: now, priority });
        return { acquired: true };
      }
      const waitToken =
        this.totalTokens >= requiredTotal
          ? 0
          : Math.ceil(
              (requiredTotal - this.totalTokens) / this.totalRefillPerMs,
            );
      return { acquired: false, waitMs: Math.max(1, waitToken, waitWindow) };
    }

    const totalCeiling =
      this.idleBorrowEnabled && this.hardRpmLimit > this.backgroundCapacity
        ? Math.max(1, this.hardRpmLimit - 1)
        : this.hardRpmLimit;
    const waitWindow = this.rollingWaitMs(totalCeiling, now);
    if (
      this.totalTokens >= 1 &&
      this.backgroundTokens >= 1 &&
      waitWindow === 0
    ) {
      this.totalTokens -= 1;
      this.backgroundTokens -= 1;
      this.degradedBackgroundTokens = Math.max(
        0,
        this.degradedBackgroundTokens - 1,
      );
      this.recentDispatches.push({ at: now, priority });
      return { acquired: true };
    }
    const waitTotal =
      this.totalTokens >= 1
        ? 0
        : Math.ceil((1 - this.totalTokens) / this.totalRefillPerMs);
    const waitBackground =
      this.backgroundTokens >= 1
        ? 0
        : Math.ceil((1 - this.backgroundTokens) / this.backgroundRefillPerMs);
    return {
      acquired: false,
      waitMs: Math.max(1, waitTotal, waitBackground, waitWindow),
    };
  }

  snapshot(now = Date.now(), quotaState: GatewayQuotaState = "normal") {
    this.pruneAndRefill(now);
    const idleBorrowActive = this.isIdleBorrowActive(now, quotaState);
    const effectiveBackgroundRpm =
      quotaState === "stopped"
        ? 0
        : quotaState === "degraded"
          ? this.degradedBackgroundCapacity
          : idleBorrowActive
            ? Math.max(
                this.backgroundCapacity,
                Math.min(
                  Math.floor(this.totalCapacity),
                  this.hardRpmLimit - 1,
                ),
              )
            : this.backgroundCapacity;
    const recentBackgroundRequests = this.recentDispatches.filter(
      (entry) => entry.priority === "background",
    ).length;
    return {
      totalTokens: this.totalTokens,
      backgroundTokens: this.backgroundTokens,
      degradedBackgroundTokens: this.degradedBackgroundTokens,
      totalCapacity: this.totalCapacity,
      backgroundCapacity: this.backgroundCapacity,
      degradedBackgroundCapacity: this.degradedBackgroundCapacity,
      hardRpmLimit: this.hardRpmLimit,
      recentWindowRequests: this.recentDispatches.length,
      recentBackgroundRequests,
      idleBorrowActive,
      effectiveBackgroundRpm,
      quotaState,
    };
  }
}

class ModelCallError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly retryable: boolean,
    readonly providerWide = false,
    readonly rate: RateMetadata = {},
  ) {
    super(message);
    this.name = "ModelCallError";
  }
}

/**
 * OpenAI-compatible providers do not agree on the shape of message content.
 * Keep only actual textual content; reasoning-only responses are deliberately
 * treated as empty so the gateway can fall through to another model.
 */
function responseContent(response: ChatPayload) {
  const raw = response.choices?.[0]?.message?.content;
  if (typeof raw === "string") return raw.trim();
  if (Array.isArray(raw)) {
    const text = raw
      .map((part) => {
        if (typeof part === "string") return part;
        if (!part || typeof part !== "object") return "";
        const value = (part as { text?: unknown }).text;
        return typeof value === "string" ? value : "";
      })
      .join("")
      .trim();
    if (text) return text;
  }
  const outputText = response.output_text;
  return typeof outputText === "string" ? outputText.trim() : "";
}

const AUDIT_MODEL_ID_PATTERN = /^[a-z0-9@][a-z0-9._:/@+-]{0,199}$/i;

/**
 * Provider response metadata is untrusted audit input. Keep useful upstream
 * identities without allowing control characters or unbounded values into
 * logs and database tooling.
 */
function auditedModelId(reportedModel: unknown, routedModel: string) {
  if (typeof reportedModel !== "string") return routedModel;
  const value = reportedModel.trim();
  return AUDIT_MODEL_ID_PATTERN.test(value) ? value : routedModel;
}

const NON_PROBE_COOLDOWN_CODES = new Set([
  "AUTH",
  "CREDITS",
  "RATE_LIMIT",
  "INSUFFICIENT_QUOTA",
  "UNKNOWN_RATE_LIMIT",
  "AI_ADMISSION_REDIS_UNAVAILABLE",
  "AI_GATEWAY_DATA_POLICY_BLOCKED",
  "FREE_QUOTA_BUDGET",
  "FREE_RESOURCE_EXPIRED",
  "QUOTA_BACKGROUND_DEGRADED",
  "QUOTA_BACKGROUND_STOPPED",
  "CREDENTIAL_COOLDOWN",
  "MODEL_NOT_AVAILABLE",
  "MODEL_CAPABILITY",
]);

function confidenceOf(value: Record<string, unknown>) {
  const confidence = Number(value.confidence);
  return Number.isFinite(confidence)
    ? Math.max(0, Math.min(1, confidence))
    : null;
}

function effectiveRouteRevision<T extends Record<string, unknown>>(
  schema: ResponseSchema<T>,
) {
  return `${AI_ROUTE_REVISION}:${responseSchemaIdentityHash(
    schema.id,
    schema.version,
  ).slice(0, 24)}`;
}

function schemaIssuesSummary(issues: readonly ResponseSchemaIssue[]) {
  return issues
    .slice(0, 8)
    .map((entry) => `${entry.path}:${entry.code}`)
    .join(", ")
    .slice(0, 300);
}

/**
 * Public marketplace payloads remain auditable. Private prompts and image URLs
 * are represented only by non-content metadata; the content-addressed hash is
 * stored separately on AiRun and is sufficient to correlate attempts.
 */
function persistedInput(
  input: Record<string, unknown>,
  dataClass: AiDataClass,
): Prisma.InputJsonValue {
  if (dataClass === "public_market") return input as Prisma.InputJsonValue;
  const messages = Array.isArray(input.messages) ? input.messages : [];
  const imageUrls = Array.isArray(input.imageUrls) ? input.imageUrls : [];
  return {
    redacted: true,
    dataClass,
    messageCount: messages.length,
    imageCount: imageUrls.length,
    maxTokens: typeof input.maxTokens === "number" ? input.maxTokens : null,
    temperature:
      typeof input.temperature === "number" ? input.temperature : null,
    costPolicy: typeof input.costPolicy === "string" ? input.costPolicy : null,
  };
}

function sleep(milliseconds: number) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

const ZHIPU_REQUEST_SPACING_MS = 5_000;
const ZHIPU_CONCURRENCY_LIMIT = 1;
const DEFAULT_RATE_LIMIT_RETRY_DELAY_MS = 60_000;

function concurrencyLimitForProvider(provider: AiProvider) {
  if (provider === "zhipu") return ZHIPU_CONCURRENCY_LIMIT;
  return MEGASEEK_MAX_CONCURRENCY;
}

/**
 * Keep the short in-provider retry staggered without allowing an unexpectedly
 * large random value or attempt number to consume the gateway deadline.
 */
export function httpRetryDelayMs(
  httpAttempt: number,
  randomSample = Math.random(),
) {
  const normalizedAttempt = Number.isFinite(httpAttempt)
    ? Math.floor(httpAttempt)
    : 1;
  const normalizedSample = Number.isFinite(randomSample) ? randomSample : 0.5;
  const boundedAttempt = Math.max(1, Math.min(2, normalizedAttempt));
  const boundedSample = Math.max(0, Math.min(1, normalizedSample));
  const baseDelayMs = 500 * boundedAttempt;
  return Math.round(baseDelayMs * (0.8 + boundedSample * 0.4));
}

function finiteInteger(value: string | null) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.floor(number)) : undefined;
}

function finiteNonnegative(value: unknown) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : undefined;
}

function firstHeader(headers: Headers, names: readonly string[]) {
  for (const name of names) {
    const value = headers.get(name);
    if (value != null) return value;
  }
  return null;
}

function durationMilliseconds(value: string | null) {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1_000);
  const match = value.match(
    /^(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m)?(?:(\d+(?:\.\d+)?)s)?$/i,
  );
  if (!match) return undefined;
  return (
    Number(match[1] ?? 0) * 3_600_000 +
    Number(match[2] ?? 0) * 60_000 +
    Number(match[3] ?? 0) * 1_000
  );
}

function isUniqueConflict(error: unknown) {
  return Boolean(
    error &&
      typeof error === "object" &&
      "code" in error &&
      (error as { code?: unknown }).code === "P2002",
  );
}

function nextUtcDay(now = new Date()) {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
  );
}

@Injectable()
export class AiGatewayService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly pending = new Map<string, Promise<AiGatewayResult<Record<string, unknown>>>>();
  private readonly logger = new Logger(AiGatewayService.name);
  private readonly catalogues = new Map<AiProvider, CatalogueCache>();
  private readonly catalogueRequests = new Map<
    AiProvider,
    Promise<Set<string> | undefined>
  >();
  private readonly credentialCooldowns = new Map<string, CredentialCooldown>();
  /**
   * A transient provider/model cooldown must not make the whole product
   * permanently unavailable.  Probes are process-local and rate-limited; the
   * persisted cooldown remains the source of truth for normal traffic.
   */
  private readonly cooldownProbeAt = new Map<string, number>();
  private readonly providerConcurrencyGates = new Map<
    AiProvider,
    ProviderConcurrencyGate
  >();
  private readonly providerNextRequestAt = new Map<AiProvider, number>();
  private readonly tokenBucket = new GatewayTokenBucket(
    MEGASEEK_IDLE_TOTAL_RPM_LIMIT,
    readAiOpsSwitches().backgroundRpmLimit,
    60_000,
    Date.now(),
    {
      idleBorrowEnabled: !readAiOpsSwitches().sprintDisabled,
      realtimeIdleWindowMs: MEGASEEK_REALTIME_IDLE_WINDOW_MS,
      idleRealtimeReserve: MEGASEEK_IDLE_REALTIME_RESERVE,
      degradedBackgroundCapacity: MEGASEEK_DEGRADED_BACKGROUND_RPM_LIMIT,
      hardRpmLimit: MEGASEEK_HARD_RPM_LIMIT,
    },
  );
  readonly quotaLedger = new AccountQuotaLedger({
    accountId: megaseekResourcePolicy().group,
    configuredLimit: megaseekResourcePolicy().dailyTokenLimit,
  });
  readonly globalAdmission = new GlobalAiAdmissionController({
    accountKey: megaseekResourcePolicy().group,
    hardRpmLimit: MEGASEEK_HARD_RPM_LIMIT,
    totalRpmLimit: MEGASEEK_RPM_LIMIT,
    backgroundRpmLimit: readAiOpsSwitches().backgroundRpmLimit,
    degradedBackgroundRpmLimit: MEGASEEK_DEGRADED_BACKGROUND_RPM_LIMIT,
    maxConcurrency: MEGASEEK_MAX_CONCURRENCY,
    backgroundMaxConcurrency: readAiOpsSwitches().backgroundMaxConcurrency,
    degradedBackgroundMaxConcurrency: MEGASEEK_DEGRADED_BACKGROUND_MAX_CONCURRENCY,
    idleSlotBorrowEnabled: readAiOpsSwitches().idleSlotBorrowEnabled,
    idleSlotBorrowIdleMs: readAiOpsSwitches().idleSlotBorrowIdleMs,
    idleSlotBorrowStartupWarmupMs:
      readAiOpsSwitches().idleSlotBorrowStartupWarmupMs,
    idleSlotBorrow429CooldownMs: readAiOpsSwitches().idleSlotBorrow429CooldownMs,
    stepped429RecoveryEnabled: readAiOpsSwitches().stepped429RecoveryEnabled,
    idleSlotBorrow429ShortCooldownMs:
      readAiOpsSwitches().idleSlotBorrow429ShortCooldownMs,
    idleSlotBorrow429ProbeCleanStreak:
      readAiOpsSwitches().idleSlotBorrow429ProbeCleanStreak,
    idleSlotBorrow429FullCleanStreak:
      readAiOpsSwitches().idleSlotBorrow429FullCleanStreak,
    idleSlotBorrow429ProbeBgRpm:
      readAiOpsSwitches().idleSlotBorrow429ProbeBgRpm,
    idleSlotBorrow429ProbeMinSpacingMs:
      readAiOpsSwitches().idleSlotBorrow429ProbeMinSpacingMs,
    dispatchPacingEnabled: readAiOpsSwitches().dispatchPacingEnabled,
    dispatchMinSpacingMs: readAiOpsSwitches().dispatchMinSpacingMs,
    concurrencyRampEnabled: readAiOpsSwitches().concurrencyRampEnabled,
    concurrencyRampStaggerMs: readAiOpsSwitches().concurrencyRampStaggerMs,
    concurrencyCapLearningEnabled:
      readAiOpsSwitches().concurrencyCapLearningEnabled,
    concurrencyCapHoldMs: readAiOpsSwitches().concurrencyCapHoldMs,
    concurrencyCapMaxHoldMs: readAiOpsSwitches().concurrencyCapMaxHoldMs,
    concurrencyCapCleanProbeMs: readAiOpsSwitches().concurrencyCapCleanProbeMs,
    tpmPacingEnabled: readAiOpsSwitches().tpmPacingEnabled,
    tpmPacingBudgetPerMin: readAiOpsSwitches().tpmPacingBudgetPerMin,
    tpmBudgetProbeUpEnabled: readAiOpsSwitches().tpmBudgetProbeUpEnabled,
    cleanWindowMs: Number.isFinite(Number(process.env.AI_ADMISSION_CLEAN_WINDOW_MS))
      ? Number(process.env.AI_ADMISSION_CLEAN_WINDOW_MS)
      : MEGASEEK_ADMISSION_CLEAN_WINDOW_MS,
    cleanSuccessesPerStep: Number.isFinite(
      Number(process.env.AI_ADMISSION_CLEAN_SUCCESSES_PER_STEP),
    )
      ? Number(process.env.AI_ADMISSION_CLEAN_SUCCESSES_PER_STEP)
      : MEGASEEK_ADMISSION_CLEAN_SUCCESSES_PER_STEP,
    redisRequired: readAiOpsSwitches().globalAdmissionRedisRequired,
  });
  private readonly deadlineBudgetEvents: Array<{
    atMs: number;
    kind: DeadlineBudgetKindKey;
    queueWaitMs: number;
    executionBudgetMs: number;
    executionUsedMs: number;
    refreshed: boolean;
    timeoutPhase?: "queue_wait" | "execution";
  }> = [];
  private admissionRedis?: Redis;
  private cleanWindowRecoveryTimer?: ReturnType<typeof setInterval>;
  private lastKnownQuotaState: GatewayQuotaState = "normal";
  private lastUncertainReconcileAtMs = 0;
  private fillerQuotaCache:
    | {
        expiresAtMs: number;
        value: {
          configured: boolean;
          available: boolean;
          quotaState: GatewayQuotaState;
          resetAt: string;
          ledger: ReturnType<AccountQuotaLedger["snapshot"]>;
        };
      }
    | undefined;
  private uncertainReconciliationStats = {
    reconciledCount: 0,
    releasedTokens: 0,
    settledEstimatedTokens: 0,
    lastReconciledAt: null as string | null,
  };
  constructor(private readonly prisma: PrismaService) {}

  setAdmissionRedisClient(
    client: AdmissionRedisClient | undefined,
    required = Boolean(client),
  ) {
    this.globalAdmission.setRedisClient(client, required);
  }

  async onApplicationBootstrap() {
    if (
      process.env.REDIS_URL?.trim() &&
      process.env.NODE_ENV?.trim().toLowerCase() !== "test" &&
      !this.admissionRedis
    ) {
      this.admissionRedis = new Redis(process.env.REDIS_URL.trim(), {
        maxRetriesPerRequest: 1,
        enableOfflineQueue: false,
      });
      this.globalAdmission.setRedisClient(
        this.admissionRedis as unknown as AdmissionRedisClient,
        true,
      );
    }
    if (
      process.env.NODE_ENV?.trim().toLowerCase() !== "test" &&
      !this.cleanWindowRecoveryTimer
    ) {
      const configuredInterval = Number(process.env.AI_ADMISSION_CLEAN_WINDOW_MS ?? 60_000);
      const intervalMs = Math.max(
        10_000,
        Math.min(600_000, Number.isFinite(configuredInterval) ? configuredInterval : 60_000),
      );
      this.cleanWindowRecoveryTimer = setInterval(() => {
        const recovered = this.globalAdmission.maybeRecoverOnCleanWindow();
        if (recovered.steppedUp) {
          this.logger.log(
            `Global AI admission clean-window recovery stepped up: rateMultiplier=${recovered.rateMultiplier}, backgroundSlotPenalty=${recovered.backgroundSlotPenalty}`,
          );
        }
      }, intervalMs);
      this.cleanWindowRecoveryTimer.unref?.();
    }
    const recovered = await this.reconcileInterruptedRuns();
    if (recovered.count > 0)
      this.logger.warn(`Recovered ${recovered.count} interrupted AI runs`);
  }

  onApplicationShutdown() {
    if (this.cleanWindowRecoveryTimer) {
      clearInterval(this.cleanWindowRecoveryTimer);
      this.cleanWindowRecoveryTimer = undefined;
    }
  }

  async reconcileInterruptedRuns(now = new Date()) {
    const graceMs = Math.max(5 * 60_000, this.gatewayDeadlineMs() + 60_000);
    const recovered = await this.prisma.aiRun.updateMany({
      where: {
        status: "running",
        startedAt: { lt: new Date(now.getTime() - graceMs) },
      },
      data: {
        status: "failed",
        errorCode: "PROCESS_INTERRUPTED",
        errorMessage: "API 进程中断，已在启动时自动回收",
        completedAt: now,
      },
    });
    await this.reconcileAgedUncertainRuns(now, { force: true }).catch(
      () => undefined,
    );
    return recovered;
  }

  /**
   * R7: Reconciles aged uncertain timeout/interrupted holds for today's UTC day
   * so timed-out pre-reservations never linger indefinitely and inflate booked
   * usage 7x above real settled tokens.
   * - Non-billed codes / immediate interrupts (latency < 2s) release to 0.
   * - Dispatched timeouts (TIMEOUT / GATEWAY_DEADLINE / NETWORK) settle a
   *   realistic prompt-processing ratio into inputTokens/quotaReservation and
   *   release the excess hold.
   */
  async reconcileAgedUncertainRuns(
    now = new Date(),
    options: { force?: boolean } = {},
  ): Promise<{
    reconciledCount: number;
    releasedTokens: number;
    settledEstimatedTokens: number;
  }> {
    const nowMs = now.getTime();
    if (!options.force && nowMs - this.lastUncertainReconcileAtMs < 30_000) {
      return {
        reconciledCount: 0,
        releasedTokens: 0,
        settledEstimatedTokens: 0,
      };
    }
    if (
      typeof this.prisma.aiRun?.findMany !== "function" ||
      typeof this.prisma.aiRun?.update !== "function"
    ) {
      return {
        reconciledCount: 0,
        releasedTokens: 0,
        settledEstimatedTokens: 0,
      };
    }
    this.lastUncertainReconcileAtMs = nowMs;

    const policy = megaseekResourcePolicy();
    const { settleAfterMs, timeoutSettleRatio } = uncertainReconcilePolicy();
    const day = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
    );
    const cutoff = new Date(nowMs - settleAfterMs);

    const agedRuns = (await this.prisma.aiRun
      .findMany({
        where: {
          quotaGroup: policy.group,
          status: "failed",
          quotaReservation: { gt: 0 },
          inputTokens: null,
          outputTokens: null,
          startedAt: { gte: day },
          OR: [
            { completedAt: { lt: cutoff } },
            { completedAt: null, startedAt: { lt: cutoff } },
          ],
        },
        select: {
          id: true,
          errorCode: true,
          latencyMs: true,
          quotaReservation: true,
        },
        orderBy: { startedAt: "asc" },
        take: 500,
      })
      .catch(() => [])) as Array<{
      id: string;
      errorCode?: string | null;
      latencyMs?: number | null;
      quotaReservation?: number | null;
    }>;

    if (agedRuns.length === 0) {
      return {
        reconciledCount: 0,
        releasedTokens: 0,
        settledEstimatedTokens: 0,
      };
    }

    let reconciledCount = 0;
    let releasedTokens = 0;
    let settledEstimatedTokens = 0;

    for (const row of agedRuns) {
      const reserved = Math.max(0, Math.floor(Number(row.quotaReservation ?? 0)));
      if (reserved <= 0) continue;
      const errCode = row.errorCode ?? "";
      const pureRelease =
        NON_BILLED_FAILURE_CODES.has(errCode) ||
        (errCode === "PROCESS_INTERRUPTED" &&
          (row.latencyMs == null || row.latencyMs < 2_000));
      const estimatedSettled = pureRelease
        ? 0
        : Math.round(reserved * timeoutSettleRatio);
      const released = Math.max(0, reserved - estimatedSettled);

      try {
        await this.prisma.aiRun.update({
          where: { id: row.id },
          data:
            estimatedSettled > 0
              ? {
                  quotaReservation: estimatedSettled,
                  inputTokens: estimatedSettled,
                  outputTokens: 0,
                }
              : {
                  quotaReservation: 0,
                },
        });
        reconciledCount += 1;
        releasedTokens += released;
        settledEstimatedTokens += estimatedSettled;
      } catch {
        // Best-effort per-row reconciliation; continue with remaining rows.
      }
    }

    if (reconciledCount > 0) {
      this.uncertainReconciliationStats = {
        reconciledCount:
          this.uncertainReconciliationStats.reconciledCount + reconciledCount,
        releasedTokens:
          this.uncertainReconciliationStats.releasedTokens + releasedTokens,
        settledEstimatedTokens:
          this.uncertainReconciliationStats.settledEstimatedTokens +
          settledEstimatedTokens,
        lastReconciledAt: now.toISOString(),
      };
    }

    return { reconciledCount, releasedTokens, settledEstimatedTokens };
  }

  configured() {
    return this.providers().length > 0;
  }

  /**
   * R10: Lightweight quota/state snapshot for filler cycle pre-checks. Avoids
   * running the full 7-query resourceStatus + K16 dashboard build on every
   * cycle start while keeping a short 5s TTL cache and exact UTC day boundaries.
   */
  async fillerQuotaSnapshot(now = new Date()) {
    const nowMs = now.getTime();
    if (this.fillerQuotaCache && this.fillerQuotaCache.expiresAtMs > nowMs) {
      return this.fillerQuotaCache.value;
    }
    const activePrimary = this.providers()[0]?.id ?? primaryProvider();
    if (activePrimary !== "megaseek") {
      const full = await this.resourceStatus();
      return {
        configured: full.configured,
        available: full.available,
        quotaState: (
          "quotaState" in full &&
          (full.quotaState === "normal" ||
            full.quotaState === "degraded" ||
            full.quotaState === "stopped")
            ? full.quotaState
            : full.available
              ? "normal"
              : "stopped"
        ) as GatewayQuotaState,
        resetAt: "resetAt" in full ? String(full.resetAt ?? "") : nextUtcDay(now).toISOString(),
        ledger: this.quotaLedger.snapshot({ now }),
      };
    }
    const policy = megaseekResourcePolicy();
    const day = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
    );
    const today = await this.prisma.aiRun
      .aggregate({
        where: { quotaGroup: policy.group, startedAt: { gte: day } },
        _sum: { quotaReservation: true },
      })
      .catch(() => ({ _sum: { quotaReservation: 0 } }));
    const todayTokens = Number(today._sum.quotaReservation ?? 0);
    const quotaState = resolveDailyQuotaState(
      todayTokens,
      policy.dailyTokenLimit,
      policy.backgroundDegradeThresholdRatio,
      policy.backgroundStopThresholdRatio,
    );
    this.lastKnownQuotaState = quotaState;
    const ledger = this.quotaLedger.snapshot({ now });
    const exhausted = this.quotaLedger.isExhausted(now);
    const effectiveQuotaState = exhausted.exhausted
      ? ("stopped" as const)
      : quotaState;
    const switches = readAiOpsSwitches();
    const value = {
      configured: this.configured(),
      available:
        this.configured() &&
        !switches.egressDisabled &&
        !exhausted.exhausted &&
        todayTokens < policy.dailyTokenLimit,
      quotaState: effectiveQuotaState,
      resetAt: nextUtcDay(now).toISOString(),
      ledger,
    };
    this.fillerQuotaCache = { expiresAtMs: nowMs + 5_000, value };
    return value;
  }

  configuredProviderIds() {
    return this.providers().map((provider) => provider.id);
  }

  providerConfigurations() {
    return providerConfigurationStatuses();
  }

  async executeJson<T extends Record<string, unknown>>(
    request: AiGatewayRequest<T>,
  ): Promise<AiGatewayResult<T>> {
    const scoped = normalizeAiRequest(request);
    scoped.costPolicy = "free_only";
    const { priority: _priority, ...dedupPayload } = scoped;
    const key = createHash("sha256")
      .update(
        JSON.stringify({
          ...dedupPayload,
          responseSchema: responseSchemaIdentity(
            scoped.responseSchema.id,
            scoped.responseSchema.version,
          ),
        }),
      )
      .digest("hex");
    const pending = this.pending.get(key);
    if (pending) return pending as Promise<AiGatewayResult<T>>;
    const execution = this.executeScopedJson(scoped);
    this.pending.set(key, execution);
    try {
      return await execution;
    } finally {
      this.pending.delete(key);
    }
  }

  async resourceStatus() {
    const activePrimary = this.providers()[0]?.id ?? primaryProvider();
    const day = new Date();
    day.setUTCHours(0, 0, 0, 0);

    if (activePrimary === "zhipu") {
      const policy = zhipuResourcePolicy();
      const [total, today] = await Promise.all([
        this.prisma.aiRun.aggregate({
          where: { quotaGroup: policy.group },
          _sum: { quotaReservation: true },
        }),
        this.prisma.aiRun.aggregate({
          where: { quotaGroup: policy.group, startedAt: { gte: day } },
          _sum: { quotaReservation: true },
        }),
      ]);
      const accountedTokens = Number(total._sum.quotaReservation ?? 0);
      const todayTokens = Number(today._sum.quotaReservation ?? 0);
      return {
        ...policy,
        provider: "zhipu" as const,
        expiresAt: Number.isFinite(policy.expiresAt.getTime())
          ? policy.expiresAt.toISOString()
          : null,
        configured: this.configured(),
        accountedTokens,
        todayTokens,
        remainingLocalBudget: Math.max(0, policy.tokenLimit - accountedTokens),
        available:
          this.configured() &&
          policy.expiresAt > new Date() &&
          accountedTokens < policy.tokenLimit &&
          todayTokens < policy.dailyTokenLimit,
        note: "本系统统计，不代表智谱账号实时余额；账号其他调用会共用资源包。",
      };
    }

    const policy = megaseekResourcePolicy();
    const now = new Date();
    await this.reconcileAgedUncertainRuns(now).catch(() => undefined);
    const oneHourAgo = new Date(now.getTime() - 3_600_000);
    const recentWindowStart = oneHourAgo > day ? oneHourAgo : day;
    const canGroupBy = typeof this.prisma.aiRun.groupBy === "function";
    const [today, recentHour, byTaskRows, recentByStatusRows, todayErrorRows] =
      await Promise.all([
        this.prisma.aiRun.aggregate({
          where: { quotaGroup: policy.group, startedAt: { gte: day } },
          _sum: { quotaReservation: true },
        }),
        this.prisma.aiRun.aggregate({
          where: {
            quotaGroup: policy.group,
            startedAt: { gte: recentWindowStart },
          },
          _sum: { quotaReservation: true },
        }),
        canGroupBy
          ? this.prisma.aiRun
              .groupBy({
                by: ["task", "status"],
                where: { quotaGroup: policy.group, startedAt: { gte: day } },
                _sum: {
                  quotaReservation: true,
                  inputTokens: true,
                  outputTokens: true,
                },
                _count: { _all: true },
              })
              .catch(() => [])
          : Promise.resolve([]),
        canGroupBy
          ? this.prisma.aiRun
              .groupBy({
                by: ["status"],
                where: {
                  quotaGroup: policy.group,
                  startedAt: { gte: recentWindowStart },
                },
                _sum: {
                  quotaReservation: true,
                  inputTokens: true,
                  outputTokens: true,
                },
                _count: { _all: true },
              })
              .catch(() => [])
          : Promise.resolve([]),
        canGroupBy
          ? this.prisma.aiRun
              .groupBy({
                by: ["errorCode"],
                where: {
                  quotaGroup: policy.group,
                  startedAt: { gte: day },
                  status: "failed",
                  errorCode: { not: null },
                },
                _count: { _all: true },
              })
              .catch(() => [])
          : Promise.resolve([]),
      ]);
    const todayTokens = Number(today._sum.quotaReservation ?? 0);
    const recentHourTokens = Number(recentHour._sum.quotaReservation ?? 0);
    const remainingDailyBudget = Math.max(
      0,
      policy.dailyTokenLimit - todayTokens,
    );
    const dailyUsageRatio =
      policy.dailyTokenLimit > 0 ? todayTokens / policy.dailyTokenLimit : 1;
    const quotaState = resolveDailyQuotaState(
      todayTokens,
      policy.dailyTokenLimit,
      policy.backgroundDegradeThresholdRatio,
      policy.backgroundStopThresholdRatio,
    );
    this.lastKnownQuotaState = quotaState;
    const backgroundDegraded = quotaState !== "normal";
    const backgroundStopped = quotaState === "stopped";
    const taskBreakdown = new Map<
      string,
      {
        tokens: number;
        settledTokens: number;
        uncertainTokens: number;
        reservedTokens: number;
        inputTokens: number;
        outputTokens: number;
        requests: number;
        succeededRequests: number;
        failedRequests: number;
        successRate: number | null;
      }
    >();
    let todaySettledTokens = 0;
    let todayReservedTokens = 0;
    let todayUncertainTokens = 0;
    let todaySucceededRequests = 0;
    let todayFailedRequests = 0;
    let todayCachedRequests = 0;
    let sawStatusBreakdown = false;

    for (const row of byTaskRows as Array<{
      task: string;
      status?: string | null;
      _sum?: {
        quotaReservation?: number | null;
        inputTokens?: number | null;
        outputTokens?: number | null;
      };
      _count?: { _all?: number };
    }>) {
      const reserved = Number(row._sum?.quotaReservation ?? 0);
      const inputTok = Number(row._sum?.inputTokens ?? 0);
      const outputTok = Number(row._sum?.outputTokens ?? 0);
      const reqCount = Number(row._count?._all ?? 0);
      const rowStatus = row.status ?? "succeeded";
      if (row.status != null) sawStatusBreakdown = true;

      let settledDelta = 0;
      let uncertainDelta = 0;
      let inFlightDelta = 0;
      let succeededDelta = 0;
      let failedDelta = 0;

      if (rowStatus === "running") {
        inFlightDelta = reserved;
      } else if (rowStatus === "failed") {
        failedDelta = reqCount;
        todayFailedRequests += reqCount;
        // Failed runs that received upstream usage (e.g. JSON parse failure after
        // HTTP 200) or aged timeout reconciliation have settled tokens; remaining hold is uncertain.
        const measured = inputTok + outputTok;
        if (measured > 0) {
          settledDelta = Math.min(reserved, measured);
          uncertainDelta = Math.max(0, reserved - settledDelta);
        } else {
          uncertainDelta = reserved;
        }
      } else if (rowStatus === "cached") {
        todayCachedRequests += reqCount;
      } else {
        succeededDelta = reqCount;
        todaySucceededRequests += reqCount;
        settledDelta = reserved;
      }

      todaySettledTokens += settledDelta;
      todayReservedTokens += inFlightDelta;
      todayUncertainTokens += uncertainDelta;

      const existing = taskBreakdown.get(row.task) ?? {
        tokens: 0,
        settledTokens: 0,
        uncertainTokens: 0,
        reservedTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        requests: 0,
        succeededRequests: 0,
        failedRequests: 0,
        successRate: null,
      };
      existing.tokens += reserved;
      existing.settledTokens += settledDelta;
      existing.uncertainTokens += uncertainDelta;
      existing.reservedTokens += inFlightDelta;
      existing.inputTokens += inputTok;
      existing.outputTokens += outputTok;
      existing.requests += reqCount;
      existing.succeededRequests += succeededDelta;
      existing.failedRequests += failedDelta;
      const taskAttempts = existing.succeededRequests + existing.failedRequests;
      existing.successRate =
        taskAttempts > 0
          ? Number((existing.succeededRequests / taskAttempts).toFixed(4))
          : null;
      taskBreakdown.set(row.task, existing);
    }

    if (!sawStatusBreakdown && taskBreakdown.size === 0 && todayTokens > 0) {
      todaySettledTokens = todayTokens;
    }

    let recentHourSettledTokens = 0;
    let sawRecentStatus = false;
    for (const row of recentByStatusRows as Array<{
      status?: string | null;
      _sum?: {
        quotaReservation?: number | null;
        inputTokens?: number | null;
        outputTokens?: number | null;
      };
    }>) {
      if (row.status == null) continue;
      sawRecentStatus = true;
      const reserved = Number(row._sum?.quotaReservation ?? 0);
      const measured =
        Number(row._sum?.inputTokens ?? 0) + Number(row._sum?.outputTokens ?? 0);
      if (row.status === "failed") {
        if (measured > 0) recentHourSettledTokens += Math.min(reserved, measured);
      } else if (row.status !== "running" && row.status !== "cached") {
        recentHourSettledTokens += reserved;
      }
    }
    if (!sawRecentStatus) {
      recentHourSettledTokens = todaySettledTokens;
    }

    let todayTimeoutRequests = 0;
    let todayRateLimit429Requests = 0;
    for (const row of todayErrorRows as Array<{
      errorCode?: string | null;
      _count?: { _all?: number };
    }>) {
      const errCode = row.errorCode ?? "";
      const cnt = Number(row._count?._all ?? 0);
      if (errCode === "TIMEOUT" || errCode === "GATEWAY_DEADLINE") {
        todayTimeoutRequests += cnt;
      } else if (
        errCode === "RATE_LIMIT" ||
        errCode === "INSUFFICIENT_QUOTA" ||
        errCode === "UNKNOWN_RATE_LIMIT"
      ) {
        todayRateLimit429Requests += cnt;
      }
    }

    const todayUpstreamAttempts = todaySucceededRequests + todayFailedRequests;
    const todaySuccessRate =
      todayUpstreamAttempts > 0
        ? Number((todaySucceededRequests / todayUpstreamAttempts).toFixed(4))
        : null;
    const todayTimeoutRate =
      todayUpstreamAttempts > 0
        ? Number((todayTimeoutRequests / todayUpstreamAttempts).toFixed(4))
        : null;
    const todayRateLimit429Rate =
      todayUpstreamAttempts > 0
        ? Number((todayRateLimit429Requests / todayUpstreamAttempts).toFixed(4))
        : null;

    const todayTokensByTask = Object.fromEntries(taskBreakdown.entries());
    const elapsedSinceDayStartMs = Math.max(60_000, now.getTime() - day.getTime());
    const elapsedHours = Math.max(1 / 60, elapsedSinceDayStartMs / 3_600_000);
    const todaySettledTokensPerHour = Math.round(todaySettledTokens / elapsedHours);
    const effectiveRecentWindowMs = Math.max(
      60_000,
      now.getTime() - recentWindowStart.getTime(),
    );
    const recentHourSettledTokensPerHour =
      elapsedSinceDayStartMs >= 3_600_000
        ? recentHourSettledTokens
        : todaySettledTokensPerHour;
    const recentHourSettledRatePerDay =
      recentHourSettledTokens > 0
        ? Math.round(
            (recentHourSettledTokens / effectiveRecentWindowMs) * 86_400_000,
          )
        : null;
    const projectedDailyTokens = projectDailyTokenUsage(
      todayTokens,
      now,
      elapsedSinceDayStartMs >= 3_600_000 ? recentHourTokens : undefined,
    );
    const projectedDailyRatio =
      policy.dailyTokenLimit > 0
        ? projectedDailyTokens / policy.dailyTokenLimit
        : 0;
    const projectedSettledDailyTokens = projectDailyTokenUsage(
      todaySettledTokens,
      now,
      elapsedSinceDayStartMs >= 3_600_000 && recentHourSettledTokens > 0
        ? recentHourSettledTokens
        : undefined,
    );
    const projectedSettledDailyRatio =
      policy.dailyTokenLimit > 0
        ? projectedSettledDailyTokens / policy.dailyTokenLimit
        : 0;
    const uncertainToSettledRatio =
      todaySettledTokens > 0
        ? Number((todayUncertainTokens / todaySettledTokens).toFixed(4))
        : null;
    const uncertainShareOfTodayTokens =
      todayTokens > 0
        ? Number((todayUncertainTokens / todayTokens).toFixed(4))
        : 0;
    const tokenBucket = this.tokenBucket.snapshot(now.getTime(), quotaState);
    const switches = readAiOpsSwitches();
    this.syncGlobalAdmissionSwitches(switches);
    const fifteenMinAgo = new Date(
      now.getTime() - switches.idleSlotBorrow429CooldownMs,
    );
    const [dbRecent15mRate429Count, dbLatestRecentRate429] = await Promise.all([
      typeof this.prisma.aiRun?.count === "function"
        ? this.prisma.aiRun
            .count({
              where: {
                quotaGroup: policy.group,
                status: "failed",
                errorCode: "RATE_LIMIT",
                startedAt: { gte: fifteenMinAgo },
              },
            })
            .catch(() => 0)
        : Promise.resolve(0),
      typeof this.prisma.aiRun?.findFirst === "function"
        ? (this.prisma.aiRun
            .findFirst({
              where: {
                quotaGroup: policy.group,
                status: "failed",
                errorCode: "RATE_LIMIT",
                startedAt: { gte: fifteenMinAgo },
              },
              orderBy: { startedAt: "desc" },
              select: { startedAt: true },
            })
            .catch(() => null) as Promise<{ startedAt?: Date | null } | null>)
        : Promise.resolve(null),
    ]);
    if (dbLatestRecentRate429?.startedAt instanceof Date) {
      this.globalAdmission.syncExternalRateLimitAt(
        dbLatestRecentRate429.startedAt.getTime(),
        now.getTime(),
      );
    }
    const recent15mRateLimit429Requests = Math.max(
      Number(dbRecent15mRate429Count ?? 0),
      this.globalAdmission.recentRateLimitCount(
        now.getTime(),
        switches.idleSlotBorrow429CooldownMs,
      ),
    );
    this.quotaLedger.syncFromDatabase({
      utcDay: utcDayKey(now),
      settledTokens: sawStatusBreakdown ? todaySettledTokens : todayTokens,
      uncertainTokens: sawStatusBreakdown ? todayUncertainTokens : 0,
      authoritativeUncertain: sawStatusBreakdown,
    });
    const ledger = this.quotaLedger.snapshot({ now });
    const exhausted = this.quotaLedger.isExhausted(now);
    const effectiveQuotaState = exhausted.exhausted
      ? ("stopped" as const)
      : quotaState;
    const baseline = buildRuntimeBaselineSummary(process.env, now);
    this.syncGlobalAdmissionSwitches(switches);
    const admission = this.globalAdmission.localDiagnostics(
      now.getTime(),
      effectiveQuotaState,
    );
    const sprintPolicy = megaseekSprintPolicy();
    const k16Summary = this.buildSprintAndDashboards({
      now,
      policy,
      todayTokens: sawStatusBreakdown ? todaySettledTokens : todayTokens,
      todayTokensByTask,
      ledger,
      admission,
      switches,
      tokenBucket,
      rate429CountLast15m: recent15mRateLimit429Requests,
      todayRateLimit429Requests,
    });
    return {
      ...policy,
      expiresAt: null,
      resetAt: nextUtcDay(now).toISOString(),
      configured: this.configured(),
      accountedTokens: todayTokens,
      todayTokens,
      todaySettledTokens,
      todayReservedTokens,
      todayUncertainTokens,
      todayUpstreamAttempts,
      todaySucceededRequests,
      todayFailedRequests,
      todayCachedRequests,
      todayTimeoutRequests,
      todayRateLimit429Requests,
      recent15mRateLimit429Requests,
      todaySuccessRate,
      todayTimeoutRate,
      todayRateLimit429Rate,
      todaySettledTokensPerHour,
      recentHourSettledTokens,
      recentHourSettledTokensPerHour,
      recentHourSettledRatePerDay,
      projectedSettledDailyTokens,
      projectedSettledDailyRatio,
      uncertainToSettledRatio,
      uncertainShareOfTodayTokens,
      uncertainReconciliation: { ...this.uncertainReconciliationStats },
      effectiveBgConcurrency: admission.limits.effectiveBgConcurrency,
      borrowedSlot: admission.limits.borrowedSlot,
      borrowBlockedReason: admission.limits.borrowBlockedReason,
      learnedConcurrencyCap: admission.concurrencyCap.learnedConcurrencyCap,
      capReason: admission.concurrencyCap.capReason,
      capUntil: admission.concurrencyCap.capUntil,
      probeState: admission.concurrencyCap.probeState,
      concurrencyCap: admission.concurrencyCap,
      tpmPacing: admission.tpmPacing,
      rateLimitRecovery: admission.rateLimitRecovery,
      dispatchPacing: admission.pacing,
      rampState: admission.rampState,
      dispatchBurst15m: admission.burstMetrics15m,
      deadlineBudget: this.deadlineBudgetSnapshot(now.getTime()),
      slotUtilization15m: admission.slotUtilization15m,
      remainingLocalBudget: remainingDailyBudget,
      remainingDailyBudget,
      dailyUsageRatio,
      quotaState: effectiveQuotaState,
      backgroundDegraded,
      backgroundStopped: backgroundStopped || exhausted.exhausted || switches.backgroundDisabled,
      todayTokensByTask,
      projectedDailyTokens,
      projectedDailyRatio,
      tokenBucket,
      switches,
      ledger,
      admission,
      baseline,
      sprintPolicy,
      sprintForecast: k16Summary.forecast,
      sprintGate: k16Summary.gate,
      dashboards: k16Summary.dashboards,
      available:
        this.configured() &&
        !switches.egressDisabled &&
        !exhausted.exhausted &&
        todayTokens < policy.dailyTokenLimit,
      note: "MegaSeek 每日 1 亿 token 免费额度（UTC 0 点重置）；80% 后台降速、95% 后台暂停并仅保留实时任务，UTC 午夜自动恢复。",
    };
  }

  private buildSprintAndDashboards(params: {
    now: Date;
    policy: ReturnType<typeof megaseekResourcePolicy>;
    todayTokens: number;
    todayTokensByTask: Record<
      string,
      { tokens: number; inputTokens: number; outputTokens: number; requests: number }
    >;
    ledger: ReturnType<AccountQuotaLedger["snapshot"]>;
    admission: ReturnType<GlobalAiAdmissionController["localDiagnostics"]>;
    switches: ReturnType<typeof readAiOpsSwitches>;
    tokenBucket: ReturnType<GatewayTokenBucket["snapshot"]>;
    inventory?: readonly SprintTaskInventorySlice[];
    pendingHumanReviews?: number;
    coreApiP95Ms?: number;
    coreApiBaselineP95Ms?: number;
    coreLatencyDegradedMinutes?: number;
    rate429CountLast15m?: number;
    todayRateLimit429Requests?: number;
    emptyContentCount?: number;
    upstreamOutageOrCircuitOpen?: boolean;
  }) {
    const { now, policy, todayTokens, todayTokensByTask, ledger, admission, switches, tokenBucket } =
      params;
    const defaultInventory: SprintTaskInventorySlice[] = params.inventory
      ? [...params.inventory]
      : [
          {
            category: "title",
            eligibleItems: 0,
            avgBatchSize: 30,
            avgTokensPerRequest: 4_500,
            avgServiceSeconds: 10,
            whitelistedForLateBorrow: true,
          },
          {
            category: "detail",
            eligibleItems: 0,
            avgBatchSize: 8,
            avgTokensPerRequest: 9_600,
            avgServiceSeconds: 20,
            whitelistedForLateBorrow: true,
          },
        ];
    const forecast = forecastMegaseekCapacity({
      now,
      effectiveDailyLimit: ledger.effectiveLimit,
      committedTokens: ledger.conservativeCommittedTokens,
      safeAvailableTokens: ledger.safeAvailableTokens,
      availableSlots: admission.limits.effectiveBgConcurrency,
      effectiveRpm: tokenBucket.effectiveBackgroundRpm,
      inventory: defaultInventory,
    });
    const gate = evaluateMegaseekSprintAllowance({
      now,
      effectiveDailyLimit: ledger.effectiveLimit,
      committedTokens: ledger.conservativeCommittedTokens,
      safeAvailableTokens: ledger.safeAvailableTokens,
      reconciliationDriftRatio: ledger.reconciliationDriftRatio,
      egressDisabled: switches.egressDisabled,
      backgroundDisabled: switches.backgroundDisabled,
      sprintDisabled: switches.sprintDisabled,
      pendingHumanReviews: params.pendingHumanReviews ?? 0,
      coreApiP95Ms: params.coreApiP95Ms,
      coreApiBaselineP95Ms: params.coreApiBaselineP95Ms,
      coreLatencyDegradedMinutes: params.coreLatencyDegradedMinutes,
      rate429CountLast15m: params.rate429CountLast15m ?? 0,
      quota429Exhausted: Boolean(ledger.exhaustedUntil),
      emptyOrTruncatedCount: params.emptyContentCount ?? 0,
      totalCompletedSampleCount: Object.values(todayTokensByTask).reduce(
        (sum, row) => sum + row.requests,
        0,
      ),
      upstreamOutageOrCircuitOpen:
        params.upstreamOutageOrCircuitOpen ?? admission.cooldownActive,
      eligibleRequestCount: forecast.eligibleRequestCount,
      requestedCategory: "title",
    });

    const requestsByBucket = Object.fromEntries(
      Object.entries(todayTokensByTask).map(([task, row]) => [task, row.requests]),
    );
    const totalRequests = Object.values(requestsByBucket).reduce(
      (sum, n) => sum + n,
      0,
    );
    const dashboards = computeDualAiDashboards({
      now,
      utilization: {
        verifiedDailyTokens: todayTokens,
        effectiveDailyLimit: ledger.effectiveLimit,
        requestsByBucket,
        totalAttempts: totalRequests,
        uniqueTasks: totalRequests,
        rollingRpmPeak: Math.max(
          tokenBucket.recentWindowRequests,
          admission.recentWindowCount,
        ),
        inFlightSlotSeconds:
          admission.slotUtilization15m.inFlightSlotSeconds > 0
            ? admission.slotUtilization15m.inFlightSlotSeconds
            : totalRequests * 15,
        totalAvailableSlotSeconds:
          admission.slotUtilization15m.inFlightSlotSeconds > 0
            ? Math.max(1, admission.slotUtilization15m.availableSlotSeconds)
            : Math.max(1, admission.limits.maxConcurrency * 86_400),
        nonEmptyQueueMinutes: totalRequests > 0 ? Math.min(1440, totalRequests) : 0,
        reachableTokens: todayTokens + forecast.reachableTokens,
        unusedQuotaBreakdown: {
          ineligible:
            forecast.unusedReason === "empty_inventory" ||
            forecast.unusedReason === "insufficient_eligible_inventory"
              ? forecast.unusedSafeTokens
              : 0,
          noData: 0,
          timeConstrained:
            forecast.unusedReason === "utc_time_exhausted"
              ? forecast.unusedSafeTokens
              : 0,
          capacityConstrained:
            forecast.unusedReason === "slot_seconds_constrained" ||
            forecast.unusedReason === "rpm_constrained"
              ? forecast.unusedSafeTokens
              : 0,
          outageOrGateBlocked:
            gate.sprintAllowed || gate.normalBackgroundAllowed
              ? 0
              : forecast.reachableTokens,
        },
        rate429Count:
          params.todayRateLimit429Requests ?? params.rate429CountLast15m ?? 0,
        quota429Count: ledger.exhaustedUntil ? 1 : 0,
        unreconciledTokens: ledger.reconciliationDrift,
        emptyContentCount: params.emptyContentCount ?? 0,
        completedResponsesCount: totalRequests,
        coreRefreshP95Ms: params.coreApiP95Ms ?? 0,
        realtimeQueueWaitP95Ms: 0,
        vmIncrementalCostJpy: 0,
        privateEgressViolations: 0,
        paidMisrouteCount: 0,
        unauthorizedPublishCount: 0,
        unauthorizedPaymentCount: 0,
      },
      business: {
        verifiedDailyTokens: todayTokens,
        newVerifiedIndependentAssets: totalRequests,
        expectedAssetOutputs: totalRequests,
        reused7dAssets: 0,
        totalVerifiedAssets: totalRequests,
        corrected30dAssets: 0,
        unknownOutputCount: 0,
        versionMismergeCount: 0,
        totalLinkDecisions: 0,
        qualifiedCandidatesConfirmed: 0,
        activeEvaluationHours: 0,
        baselineHumanMinutesForSameLoad: 0,
        actualEvaluationMinutes: 0,
        actualCorrectionMinutes: 0,
        actualMaintenanceMinutes: 0,
        reviewedItemsCount: 0,
        duplicateClaimsCount: 0,
        totalClaimsCount: 0,
        top20ApprovedCount: 0,
        top20ShownCount: 0,
        top20TargetSlots: 20,
        weightedMissedHighValueCount: 0,
        e1MedianAbsoluteErrorJpy: null,
        e1DirectionalBiasJpy: null,
        e1P25P75CoveredCount: 0,
        e1EvaluableCount: 0,
        e1TotalCandidatesCount: 0,
        realizedContribution30dJpy: 0,
        unsoldInventoryCount: 0,
        ruleSavedHumanMinutes: 0,
        ruleNewErrorAndMaintenanceMinutes: 0,
        repeatErrorCount: 0,
        totalAuditedItems: 0,
        offlineCompletedCoreOps: 0,
        totalCoreOpsDuringOutage: 0,
      },
    });
    return { forecast, gate, dashboards, policy };
  }

  async sprintAndDashboardSnapshot(options: {
    now?: Date;
    inventory?: readonly SprintTaskInventorySlice[];
    pendingHumanReviews?: number;
    coreApiP95Ms?: number;
    coreApiBaselineP95Ms?: number;
    coreLatencyDegradedMinutes?: number;
    rate429CountLast15m?: number;
    upstreamOutageOrCircuitOpen?: boolean;
  } = {}) {
    const status = await this.resourceStatus();
    if (status.provider !== "megaseek") {
      return {
        provider: status.provider,
        sprintForecast: null,
        sprintGate: null,
        dashboards: null,
      };
    }
    const now = options.now ?? new Date();
    const policy = megaseekResourcePolicy();
    const rebuilt = this.buildSprintAndDashboards({
      now,
      policy,
      todayTokens: status.todaySettledTokens ?? status.todayTokens,
      todayTokensByTask: status.todayTokensByTask,
      ledger: status.ledger,
      admission: status.admission,
      switches: status.switches,
      tokenBucket: status.tokenBucket,
      inventory: options.inventory,
      pendingHumanReviews: options.pendingHumanReviews,
      coreApiP95Ms: options.coreApiP95Ms,
      coreApiBaselineP95Ms: options.coreApiBaselineP95Ms,
      coreLatencyDegradedMinutes: options.coreLatencyDegradedMinutes,
      rate429CountLast15m:
        options.rate429CountLast15m ??
        status.recent15mRateLimit429Requests ??
        0,
      todayRateLimit429Requests: status.todayRateLimit429Requests ?? 0,
      upstreamOutageOrCircuitOpen: options.upstreamOutageOrCircuitOpen,
    });
    return {
      provider: status.provider,
      model: status.model,
      sprintForecast: rebuilt.forecast,
      sprintGate: rebuilt.gate,
      dashboards: rebuilt.dashboards,
    };
  }

  async prometheusMetricsText(options: {
    now?: Date;
    inventory?: readonly SprintTaskInventorySlice[];
    pendingHumanReviews?: number;
  } = {}): Promise<string> {
    const snap = await this.sprintAndDashboardSnapshot(options);
    if (!snap.sprintForecast || !snap.sprintGate || !snap.dashboards) {
      return `# HELP tokusatsu_ai_provider_active Active AI provider status\n# TYPE tokusatsu_ai_provider_active gauge\ntokusatsu_ai_provider_active{provider="${snap.provider}"} 1\n`;
    }
    return formatAiPrometheusMetrics({
      provider: snap.provider,
      model: snap.model ?? megaseekResourcePolicy().model,
      forecast: snap.sprintForecast,
      gate: snap.sprintGate,
      dashboards: snap.dashboards,
    });
  }

  async baselineStatus(now = new Date()) {
    const policy = megaseekResourcePolicy();
    const day = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
    );
    const telemetryWindowDays = 7;
    const telemetrySince = new Date(
      now.getTime() - telemetryWindowDays * 86_400_000,
    );
    const [today, telemetryRows] = await Promise.all([
      this.prisma.aiRun
        .aggregate({
          where: { quotaGroup: policy.group, startedAt: { gte: day } },
          _sum: { quotaReservation: true },
        })
        .catch(() => ({ _sum: { quotaReservation: 0 } })),
      typeof this.prisma.recommendationTelemetryEvent?.findMany === "function"
        ? (this.prisma.recommendationTelemetryEvent
            .findMany({
              where: { createdAt: { gte: telemetrySince, lte: now } },
              select: {
                eventType: true,
                surface: true,
                board: true,
                itemId: true,
                physicalUnitGroupId: true,
                accountId: true,
                rejectReason: true,
                reviewDurationMs: true,
                searchExperimentId: true,
                rankPosition: true,
                createdAt: true,
              },
              orderBy: { createdAt: "desc" },
              take: 20_000,
            })
            .catch(() => []) as Promise<RecommendationTelemetryRow[]>)
        : Promise.resolve([] as RecommendationTelemetryRow[]),
    ]);
    const todayTokens = Number(today._sum.quotaReservation ?? 0);
    const baseline = buildRuntimeBaselineSummary(process.env, now);
    const funnel24h = await buildUsageFunnel24h(this.prisma as never, {
      now,
      providerConfigured: this.configured(),
      dailyUsedTokens: todayTokens,
      dailyTokenLimit: policy.dailyTokenLimit,
    });
    const telemetry = computeRecommendationTelemetryBaseline(telemetryRows, {
      windowDays: telemetryWindowDays,
      since: telemetrySince,
      until: now,
      surface: null,
      searchExperimentId: null,
    });
    return {
      baseline,
      funnel24h,
      telemetry,
      switches: baseline.switches,
      ledger: this.quotaLedger.snapshot({ now }),
      admission: this.globalAdmission.localDiagnostics(now.getTime()),
    };
  }

  tokenBucketSnapshot(now = Date.now()) {
    return this.tokenBucket.snapshot(now, this.lastKnownQuotaState);
  }

  private async executeScopedJson<T extends Record<string, unknown>>(
    request: AiGatewayRequest<T>,
  ): Promise<AiGatewayResult<T>> {
    if (request.imageUrls?.some((url) => !isSafeExternalImageUrl(url)))
      throw new BadRequestException({
        code: "AI_IMAGE_URL_INVALID",
        message: "图片地址必须是无凭据的公网 HTTPS URL",
        retryable: false,
      });
    const priority = resolveRequestPriority(request);
    const gatewayDeadlineMs = this.gatewayDeadlineMs();
    const deadlineBudget = resolveGatewayDeadlineBudget({
      task: request.task,
      priority,
      gatewayDeadlineMs,
      timeoutMs: request.timeoutMs,
      queueBudgetMs: request.queueBudgetMs,
      executionBudgetMs: request.executionBudgetMs,
      estimatedExecutionMs: request.estimatedExecutionMs,
    });
    const deadlineAt = Date.now() + deadlineBudget.totalBudgetMs;
    const dataClass = request.dataClass ?? "user_private";
    const costPolicy = this.costPolicy(request.costPolicy);
    const responseSchema = request.responseSchema;
    const configuredProviders = this.providers();
    if (!configuredProviders.length)
      throw new ServiceUnavailableException({
        code: "AI_GATEWAY_NOT_CONFIGURED",
        message: "AI 服务尚未配置，请添加至少一个模型服务凭证",
      });

    const switches = readAiOpsSwitches();
    if (priority === "background" && switches.backgroundDisabled) {
      throw new ServiceUnavailableException({
        code: "AI_BACKGROUND_DISABLED",
        message: "后台 AI 开关已关闭，实时功能与本地业务不受影响",
        deferred: true,
        retryable: true,
        dataClass,
        costPolicy,
      });
    }
    const rawPrivacyEligible = configuredProviders.filter((provider) =>
      provider.allowsDataClass(dataClass),
    );
    // R6: Remove expired Zhipu gift package (and never route background/filler
    // tasks to Zhipu when a primary text provider is configured). Keeping an
    // expired Zhipu fallback in the candidate list both halved MegaSeek's
    // fairCandidateDeadline AND produced FREE_RESOURCE_EXPIRED on every timeout.
    const nonZhipuEligible = rawPrivacyEligible.filter(
      (provider) => provider.id !== "zhipu",
    );
    const zhipuDisallowedAsFallback =
      nonZhipuEligible.length > 0 &&
      (priority === "background" || isZhipuFreeResourceExpired());
    const privacyEligible = zhipuDisallowedAsFallback
      ? nonZhipuEligible
      : rawPrivacyEligible;
    if (!privacyEligible.length)
      throw new ServiceUnavailableException({
        code: "AI_GATEWAY_DATA_POLICY_BLOCKED",
        message:
          "现有模型凭据不允许处理这类数据，请调整数据授权或改用公开商品信息",
        deferred: true,
        retryable: false,
        dataClass,
        costPolicy,
      });
    // K02 unbypassable egress guard: verify whitelisted task, dataClass and deep payload hygiene
    // before cache lookup or any upstream attempt.
    const preEgressCheck = evaluateExternalEgress({
      provider: "zhipu",
      task: request.task,
      dataClass,
      messages: request.messages,
    });
    if (!preEgressCheck.allowed) {
      throw new ServiceUnavailableException({
        code: "AI_GATEWAY_DATA_POLICY_BLOCKED",
        message: preEgressCheck.reason,
        deferred: true,
        retryable: false,
        dataClass,
        costPolicy,
        violations: preEgressCheck.violations.map((v) => v.code),
      });
    }
    const sanitizedRequest: AiGatewayRequest<T> = {
      ...request,
      messages: preEgressCheck.sanitizedMessages,
    };
    const input = {
      messages: sanitizedRequest.messages,
      imageUrls: sanitizedRequest.imageUrls ?? [],
      maxTokens: sanitizedRequest.maxTokens,
      temperature: sanitizedRequest.temperature ?? 0.1,
      dataClass,
      costPolicy,
      responseSchema: responseSchemaIdentity(
        responseSchema.id,
        responseSchema.version,
      ),
    };
    const inputHash = createHash("sha256")
      .update(JSON.stringify(input))
      .digest("hex");
    const routeRevision = effectiveRouteRevision(responseSchema);
    const cacheKey = createHash("sha256")
      .update(`${request.task}:${inputHash}:${routeRevision}`)
      .digest("hex");

    if (!sanitizedRequest.bypassCache && dataClass === "public_market") {
      const cachedResult = await this.cachedResult<T>(
        cacheKey,
        sanitizedRequest,
        input,
        inputHash,
        routeRevision,
        privacyEligible,
        dataClass,
        costPolicy,
      );
      if (cachedResult) return cachedResult;
    }

    if (switches.egressDisabled) {
      throw new ServiceUnavailableException({
        code: "AI_EGRESS_DISABLED",
        message: "AI 外发总开关已关闭，仅允许缓存命中与本地规则运行",
        deferred: true,
        retryable: true,
        dataClass,
        costPolicy,
      });
    }

    // A validated public-market cache remains usable while its upstream is in
    // cooldown. Only fresh generation needs provider/model readiness; checking
    // cooldown first made already-paid translations disappear during outages.
    const providerReadiness = await Promise.all(
      privacyEligible.map(async (provider) => {
        const state = await this.providerState(provider.id);
        return {
          provider,
          state,
          ready: !state?.cooldownUntil || state.cooldownUntil <= new Date(),
        };
      }),
    );
    const readyProviders = providerReadiness.flatMap(({ provider, ready }) =>
      ready ? [provider] : [],
    );
    const providers = [...readyProviders];
    if (!providers.length) {
      const probe = providerReadiness.find(
        ({ provider, state }) =>
          Boolean(state?.cooldownUntil && state.cooldownUntil > new Date()) &&
          this.canProbeCooldown(`provider:${provider.id}`, state),
      );
      if (probe) {
        providers.push(probe.provider);
        this.markCooldownProbe(`provider:${probe.provider.id}`);
      }
    }
    if (!providers.length) {
      const accountGroupUnavailable = providerReadiness.every(
        ({ state }) => state?.lastErrorCode === "MODEL_NOT_AVAILABLE",
      );
      throw new ServiceUnavailableException({
        code: "AI_GATEWAY_ALL_PROVIDERS_COOLDOWN",
        message: accountGroupUnavailable
          ? "AI 密钥已配置，但上游账号组当前没有可调度模型；系统已暂停重复请求并等待上游恢复"
          : "AI 服务商正在额度或故障冷却中，系统会在恢复后自动继续",
        retryable: true,
        dataClass,
        costPolicy,
      });
    }

    const catalogues = new Map<AiProvider, Set<string> | undefined>();
    await Promise.all(
      providers.map(async (provider) => {
        catalogues.set(
          provider.id,
          await this.availableModelIdsFor(
            provider,
            false,
            deadlineAt,
            routeUsesLiveCatalogue(request.task, provider.id),
          ),
        );
      }),
    );

    const providerById = new Map(
      providers.map((provider) => [provider.id, provider]),
    );
    const availableModels = new Map<AiProvider, ReadonlySet<string>>();
    for (const [provider, models] of catalogues) {
      if (models) availableModels.set(provider, models);
    }
    const providerIds = providers.map((provider) => provider.id);
    const hasImages = Boolean(request.imageUrls?.length);
    let candidates = candidatesForTask(request.task, providerIds, {
      costPolicy,
      requiresVision: hasImages,
      rotationSeed: inputHash,
      availableModels,
      costTierFor: (provider, model) =>
        providerById.get(provider)?.costTierFor(model) ?? "unknown",
    });

    if (request.task === "image_analysis") {
      // Pure vision task: if no vision-capable provider is available, soft-fail
      // with deferred so callers/workers do not crash.
      if (!candidates.length) {
        throw new ServiceUnavailableException({
          code: "AI_VISION_DEFERRED",
          deferred: true,
          reason: "no_vision_provider",
          message: "当前可用模型不支持图片视觉分析，任务已降级延后",
          retryable: false,
          dataClass,
          costPolicy,
        });
      }
    } else if (hasImages) {
      // Text + optional image tasks (e.g. product_identification / complex_analysis):
      // MegaSeek is text-only, so degrade to text-only path when no vision
      // provider is available, or keep text-only candidates as fallback if the
      // vision provider fails.
      const textCandidates = candidatesForTask(request.task, providerIds, {
        costPolicy,
        requiresVision: false,
        rotationSeed: inputHash,
        availableModels,
        costTierFor: (provider, model) =>
          providerById.get(provider)?.costTierFor(model) ?? "unknown",
      });
      const existingKeys = new Set(
        candidates.map((entry) => modelStateKey(entry.provider, entry.model)),
      );
      candidates = [
        ...candidates,
        ...textCandidates.filter(
          (entry) =>
            !existingKeys.has(modelStateKey(entry.provider, entry.model)),
        ),
      ];
    }

    if (!candidates.length) {
      throw new ServiceUnavailableException({
        code:
          costPolicy === "free_only"
            ? "AI_GATEWAY_NO_FREE_MODEL"
            : "AI_GATEWAY_NO_ELIGIBLE_MODEL",
        message:
          costPolicy === "free_only"
            ? "已配置的免费或促销模型目前不满足本次任务要求"
            : "当前任务或视觉能力要求下没有可用模型",
        retryable: false,
        dataClass,
        costPolicy,
      });
    }

    // If every candidate model is cooling, allow at most one controlled probe
    // for a transient (non-quota) failure.  This is what lets an interaction
    // recover from a stale/background cooldown without hammering a provider.
    const modelStates = new Map<string, CooldownState | null>();
    await Promise.all(
      candidates.map(async (candidate) => {
        modelStates.set(
          modelStateKey(candidate.provider, candidate.model),
          await this.modelState(candidate.provider, candidate.model),
        );
      }),
    );
    const hasReadyModel = candidates.some((candidate) => {
      const state = modelStates.get(
        modelStateKey(candidate.provider, candidate.model),
      );
      return !state?.cooldownUntil || state.cooldownUntil <= new Date();
    });
    let modelProbeKey: string | undefined;
    if (!hasReadyModel) {
      const probe = candidates.find((candidate) => {
        const key = modelStateKey(candidate.provider, candidate.model);
        const state = modelStates.get(key);
        return Boolean(
          state?.cooldownUntil &&
            state.cooldownUntil > new Date() &&
            this.canProbeCooldown(`model:${key}`, state),
        );
      });
      if (probe) {
        modelProbeKey = modelStateKey(probe.provider, probe.model);
        this.markCooldownProbe(`model:${modelProbeKey}`);
      }
    }

    const errors: AttemptError[] = [];
    const disabledProviders = new Set<AiProvider>();
    const attemptedProviders = new Set<AiProvider>();
    const providerDeadlines = new Map<AiProvider, number>();
    let attempt = 0;

    for (const [candidateIndex, candidate] of candidates.entries()) {
      const provider = providerById.get(candidate.provider);
      if (!provider || disabledProviders.has(candidate.provider)) continue;
      attempt += 1;
      if (Date.now() >= deadlineAt) {
        errors.push({ ...candidate, attempt, code: "GATEWAY_DEADLINE" });
        break;
      }
      const fallbackUsed = attempt > 1;
      const catalogue = catalogues.get(provider.id);
      if (!catalogue) {
        errors.push({
          provider: provider.id,
          model: candidate.model,
          attempt,
          code: "CATALOGUE_UNAVAILABLE",
        });
        disabledProviders.add(provider.id);
        await this.recordCatalogueUnavailable(
          provider,
          candidate.model,
          request,
          input,
          inputHash,
          attempt,
          fallbackUsed,
        );
        continue;
      }
      if (!catalogue.has(candidate.model)) {
        errors.push({
          provider: provider.id,
          model: candidate.model,
          attempt,
          code: "MODEL_NOT_AVAILABLE",
        });
        await this.recordUnavailableModel(
          provider,
          candidate.model,
          request,
          input,
          inputHash,
          attempt,
          fallbackUsed,
        );
        continue;
      }
      const modelKey = modelStateKey(provider.id, candidate.model);
      const modelState = await this.modelState(provider.id, candidate.model);
      modelStates.set(modelKey, modelState);
      const selectedProbeStillAllowed =
        modelKey === modelProbeKey &&
        (!modelState?.lastErrorCode ||
          !NON_PROBE_COOLDOWN_CODES.has(modelState.lastErrorCode));
      if (
        modelState?.cooldownUntil &&
        modelState.cooldownUntil > new Date() &&
        !selectedProbeStillAllowed
      ) {
        errors.push({
          provider: provider.id,
          model: candidate.model,
          attempt,
          code: "MODEL_COOLDOWN",
        });
        continue;
      }

      const untriedProviderCount = new Set(
        candidates
          .slice(candidateIndex + 1)
          .map((entry) => entry.provider)
          .filter(
            (id) =>
              id !== provider.id &&
              !attemptedProviders.has(id) &&
              !disabledProviders.has(id),
          ),
      ).size;
      attemptedProviders.add(provider.id);
      const candidateDeadlineAt =
        providerDeadlines.get(provider.id) ??
        this.fairCandidateDeadline(
          deadlineAt,
          untriedProviderCount,
          request.task,
        );
      providerDeadlines.set(provider.id, candidateDeadlineAt);
      if (Date.now() >= candidateDeadlineAt) {
        // Candidates are provider-major. Every model behind one upstream must
        // share that upstream's fair slice, otherwise a provider with many
        // configured models can consume nearly the entire gateway deadline.
        errors.push({
          provider: provider.id,
          model: candidate.model,
          attempt,
          code: "TIMEOUT",
        });
        disabledProviders.add(provider.id);
        continue;
      }
      const attemptStartedAt = new Date();
      const run = await this.prisma.aiRun.create({
        data: {
          itemId: request.itemId,
          sellerId: request.sellerId,
          task: request.task,
          provider: provider.id,
          requestedModel: candidate.model,
          status: "running",
          inputHash,
          input: persistedInput(input, dataClass),
          fallbackUsed,
          attempt,
          startedAt: attemptStartedAt,
        },
      });
      const startedAt = Date.now();
      let providerBudgetReservation = 0;
      let quotaState: GatewayQuotaState = "normal";
      const candidateRequest: AiGatewayRequest<T> =
        sanitizedRequest.imageUrls?.length &&
        !modelAcceptsImages(provider.id, candidate.model)
          ? { ...sanitizedRequest, imageUrls: undefined }
          : sanitizedRequest;
      let requestDispatchedToUpstream = false;
      let responseUsageSettled = false;
      try {
        const reserved = await this.reserveProviderBudget(
          provider,
          candidate.model,
          candidateRequest,
          run.id,
          priority,
        );
        providerBudgetReservation = reserved.reservation;
        quotaState = reserved.quotaState;
        const response = await this.callModel(
          provider,
          candidate.model,
          candidateRequest,
          priority,
          quotaState,
          candidateDeadlineAt,
          deadlineAt,
          deadlineBudget,
          () => {
            requestDispatchedToUpstream = true;
          },
        );
        if (providerBudgetReservation > 0) {
          const actualUsage = extractActualUsageTokens(response.usage);
          const inputTokens = finiteNonnegative(response.usage?.prompt_tokens);
          const outputTokens = finiteNonnegative(
            response.usage?.completion_tokens,
          );
          const usage =
            actualUsage ??
            (provider.id === "megaseek"
              ? estimatedUncertainTokenHold(
                  candidateRequest.messages,
                  candidateRequest.maxTokens,
                  providerBudgetReservation,
                )
              : providerBudgetReservation);
          if (actualUsage !== undefined) responseUsageSettled = true;
          if (provider.id === "megaseek") {
            this.quotaLedger.settle({
              attemptId: run.id,
              actualTokens: actualUsage,
              upstreamHeaders: response.__upstreamHeaders,
            });
          }
          await this.prisma.aiRun.update({
            where: { id: run.id },
            data: { quotaReservation: usage, inputTokens, outputTokens },
          });
        }
        const content = responseContent(response);
        if (!content) {
          const finishReason = response.choices?.[0]?.finish_reason;
          throw new ModelCallError(
            finishReason === "length"
              ? "[TRUNCATED_EMPTY] 模型思考/输出耗尽 max_tokens（finish_reason=length）"
              : "模型返回为空",
            "EMPTY_RESPONSE",
            true,
          );
        }

        const extracted = extractSingleJsonObject(content);
        if (!extracted.ok) {
          throw new ModelCallError(
            `[${extracted.code}] ${extracted.message}`,
            extracted.code === "EMPTY_RESPONSE"
              ? "EMPTY_RESPONSE"
              : "INVALID_JSON",
            true,
          );
        }
        const parsed = extracted.value;

        let validation: ResponseValidationResult<T>;
        try {
          validation = responseSchema.validate(parsed);
        } catch {
          throw new ModelCallError(
            "服务端响应校验器执行失败",
            "RESPONSE_VALIDATOR_ERROR",
            false,
          );
        }
        if (!validation.success)
          throw new ModelCallError(
            `模型输出不符合响应契约（${schemaIssuesSummary(validation.issues)}）`,
            "OUTPUT_SCHEMA_INVALID",
            true,
          );
        const data = validation.value;

        const actualModel = auditedModelId(response.model, candidate.model);
        const confidence = confidenceOf(data);
        const completedAt = new Date();
        const expiresAt = new Date(
          Date.now() +
            (request.cacheTtlMs ?? this.defaultCacheTtl(request.task)),
        );
        const persistenceWrites: Promise<unknown>[] = [
          this.prisma.aiRun.update({
            where: { id: run.id },
            data: {
              actualModel,
              status: "succeeded",
              ...(dataClass === "public_market"
                ? { output: data as Prisma.InputJsonValue }
                : {}),
              confidence,
              latencyMs: Date.now() - startedAt,
              inputTokens: response.usage?.prompt_tokens,
              outputTokens: response.usage?.completion_tokens,
              completedAt,
            },
          }),
          this.updateModelSuccess(
            provider.id,
            candidate.model,
            request.task,
            attemptStartedAt,
          ),
          this.updateProviderSuccess(provider.id, attemptStartedAt),
        ];
        if (dataClass === "public_market")
          persistenceWrites.push(
            this.prisma.aiCache.upsert({
              where: { key: cacheKey },
              update: {
                task: request.task,
                inputHash,
                routeRevision,
                provider: provider.id,
                model: candidate.model,
                output: data as Prisma.InputJsonValue,
                confidence,
                expiresAt,
              },
              create: {
                key: cacheKey,
                task: request.task,
                inputHash,
                routeRevision,
                provider: provider.id,
                model: candidate.model,
                output: data as Prisma.InputJsonValue,
                confidence,
                expiresAt,
              },
            }),
          );
        await Promise.all(persistenceWrites);
        this.clearCooldownProbe(provider.id, candidate.model);
        const actualUsageForResult = extractActualUsageTokens(response.usage);
        const inputTokensForResult = finiteNonnegative(
          response.usage?.prompt_tokens,
        );
        const outputTokensForResult = finiteNonnegative(
          response.usage?.completion_tokens,
        );
        const resultUsage =
          actualUsageForResult !== undefined ||
          inputTokensForResult !== undefined ||
          outputTokensForResult !== undefined
            ? {
                inputTokens: inputTokensForResult ?? 0,
                outputTokens: outputTokensForResult ?? 0,
                totalTokens:
                  actualUsageForResult ??
                  (inputTokensForResult ?? 0) + (outputTokensForResult ?? 0),
              }
            : undefined;
        return {
          data,
          provider: provider.id,
          model: candidate.model,
          requestedModel: candidate.model,
          runId: run.id,
          cached: false,
          fallbackUsed,
          confidence,
          ...(resultUsage ? { usage: resultUsage } : {}),
          ...(response.__timing ? { timing: response.__timing } : {}),
        };
      } catch (error) {
        const normalized = this.normalizeError(error);
        const nonBilledFailure =
          !requestDispatchedToUpstream ||
          NON_BILLED_FAILURE_CODES.has(normalized.code);
        const settledFailureReservation =
          providerBudgetReservation > 0 && !responseUsageSettled
            ? nonBilledFailure
              ? 0
              : provider.id === "megaseek"
                ? estimatedUncertainTokenHold(
                    candidateRequest.messages,
                    candidateRequest.maxTokens,
                    providerBudgetReservation,
                  )
                : providerBudgetReservation
            : undefined;
        if (provider.id === "megaseek" && providerBudgetReservation > 0 && !responseUsageSettled) {
          this.quotaLedger.settle({
            attemptId: run.id,
            failedBeforeSend: nonBilledFailure,
            uncertainTokens: settledFailureReservation,
          });
        }
        errors.push({
          provider: provider.id,
          model: candidate.model,
          attempt,
          code: normalized.code,
          message: normalized.message.slice(0, 160),
        });
        if (normalized.providerWide) disabledProviders.add(provider.id);
        if (
          normalized.code === "MODEL_NOT_AVAILABLE" ||
          normalized.code === "MODEL_CAPABILITY"
        )
          this.catalogues.delete(provider.id);
        const backgroundQuotaGated =
          normalized.code === "QUOTA_BACKGROUND_DEGRADED" ||
          normalized.code === "QUOTA_BACKGROUND_STOPPED";
        await Promise.all([
          this.prisma.aiRun.update({
            where: { id: run.id },
            data: {
              status: "failed",
              ...(settledFailureReservation !== undefined
                ? { quotaReservation: settledFailureReservation }
                : {}),
              latencyMs: Date.now() - startedAt,
              errorCode: normalized.code,
              errorMessage: normalized.message.slice(0, 500),
              completedAt: new Date(),
            },
          }),
          backgroundQuotaGated
            ? Promise.resolve()
            : this.updateModelFailure(
                provider.id,
                candidate.model,
                request.task,
                normalized,
              ),
          !backgroundQuotaGated && normalized.providerWide
            ? this.updateProviderFailure(provider.id, normalized)
            : Promise.resolve(),
        ]);
        if (
          normalized.code === "GATEWAY_DEADLINE" ||
          normalized.code === "RESPONSE_VALIDATOR_ERROR"
        )
          break;
      }
    }

    const deadlineExceeded =
      Date.now() >= deadlineAt ||
      errors.some((error) => error.code === "GATEWAY_DEADLINE");
    const errorCodes = new Set(errors.map((error) => error.code));
    const backgroundQuotaStopped =
      errors.length > 0 &&
      [...errorCodes].every((code) => code === "QUOTA_BACKGROUND_STOPPED");
    const backgroundQuotaDegraded =
      errors.length > 0 &&
      [...errorCodes].every((code) => code === "QUOTA_BACKGROUND_DEGRADED");
    const catalogueUnavailable =
      errors.length > 0 &&
      [...errorCodes].every((code) => code === "CATALOGUE_UNAVAILABLE");
    const dataPolicyBlocked =
      errors.length > 0 &&
      [...errorCodes].every((code) => code === "AI_GATEWAY_DATA_POLICY_BLOCKED");
    const redisAdmissionUnavailable =
      errors.length > 0 &&
      [...errorCodes].every((code) => code === "AI_ADMISSION_REDIS_UNAVAILABLE");
    const quotaOrCooldown =
      errors.length > 0 &&
      [...errorCodes].every((code) =>
        [
          "RATE_LIMIT",
          "INSUFFICIENT_QUOTA",
          "UNKNOWN_RATE_LIMIT",
          "FREE_QUOTA_BUDGET",
          "MODEL_COOLDOWN",
          "CREDENTIAL_COOLDOWN",
          "CREDITS",
        ].includes(code),
      );
    const terminalCode = dataPolicyBlocked
      ? "AI_GATEWAY_DATA_POLICY_BLOCKED"
      : redisAdmissionUnavailable
        ? "AI_ADMISSION_REDIS_UNAVAILABLE"
        : deadlineExceeded
          ? "AI_GATEWAY_DEADLINE_EXCEEDED"
          : backgroundQuotaStopped
            ? "AI_BACKGROUND_QUOTA_STOPPED"
            : backgroundQuotaDegraded
              ? "AI_BACKGROUND_QUOTA_DEGRADED"
              : catalogueUnavailable
                ? "AI_GATEWAY_CATALOGUE_UNAVAILABLE"
                : quotaOrCooldown
                  ? "AI_GATEWAY_CAPACITY_COOLDOWN"
                  : "AI_GATEWAY_UNAVAILABLE";
    const terminalMessage = dataPolicyBlocked
      ? "请求包含受禁止的私有或敏感数据，已被出口策略硬隔离"
      : redisAdmissionUnavailable
        ? "全局 Redis 准入服务暂不可用，已按安全策略暂停新外发请求"
        : deadlineExceeded
          ? "AI 模型池已达到本轮时间上限，请重试"
          : backgroundQuotaStopped
            ? "每日额度已使用超过 95%，后台与填充任务已暂停，仅保留实时任务至 UTC 0 点自动恢复"
            : backgroundQuotaDegraded
              ? "每日额度已使用超过 80%，后台低优先级任务已降速，仅保留实时与高优先级任务全速运行"
              : catalogueUnavailable
                ? "模型目录暂时无法验证，系统已停止向未知模型发送请求"
                : quotaOrCooldown
                  ? "免费额度或请求频率正在恢复，系统会在冷却结束后自动继续"
                  : "当前 AI 模型池均不可用，请稍后重试";
    throw new ServiceUnavailableException({
      code: terminalCode,
      message: terminalMessage,
      ...(backgroundQuotaStopped || backgroundQuotaDegraded
        ? { deferred: true, quotaResetAt: nextUtcDay().toISOString() }
        : {}),
      retryable: true,
      deadlineMs: deadlineBudget.totalBudgetMs,
      deadlineBudget,
      dataClass,
      costPolicy,
      attempts: errors,
    });
  }

  async availableModelIds(force = false) {
    const modelSets = await this.providerCatalogueSnapshot(force);
    const available = modelSets.filter(
      (entry): entry is ProviderCatalogueSnapshot & { models: Set<string> } =>
        entry.models instanceof Set,
    );
    if (!available.length) return undefined;
    return new Set(
      available.flatMap(({ provider, models }) =>
        [...models].map((model) => modelStateKey(provider, model)),
      ),
    );
  }

  async providerCatalogueSnapshot(force = false): Promise<ProviderCatalogueSnapshot[]> {
    return Promise.all(this.providers().map(async (provider) => {
      const models = await this.availableModelIdsFor(provider, force);
      return {
        provider: provider.id,
        // Return a copy so status consumers cannot alter execution's cache.
        models: models ? new Set(models) : undefined,
        evidence: provider.staticModelIds?.length
          ? "operator_static_route"
          : this.catalogues.get(provider.id)?.evidence ?? "catalogue_unavailable",
      };
    }));
  }

  private providers() {
    return configuredProviderRuntimes(providerOrder());
  }

  private async cachedResult<T extends Record<string, unknown>>(
    cacheKey: string,
    request: AiGatewayRequest<T>,
    input: Record<string, unknown>,
    inputHash: string,
    routeRevision: string,
    providers: ProviderRuntime[],
    dataClass: AiDataClass,
    costPolicy: AiCostPolicy,
  ): Promise<AiGatewayResult<T> | undefined> {
    if (dataClass !== "public_market") return undefined;
    const cached = await this.prisma.aiCache.findUnique({
      where: { key: cacheKey },
    });
    if (
      !cached ||
      cached.expiresAt <= new Date() ||
      cached.routeRevision !== routeRevision ||
      !cached.provider ||
      !isAiProvider(cached.provider)
    )
      return undefined;
    const provider = providers.find((entry) => entry.id === cached.provider);
    if (!provider || !provider.allowsDataClass(dataClass)) return undefined;
    const tier = provider.costTierFor(cached.model);
    if (costPolicy === "free_only" && tier !== "free" && tier !== "promotion")
      return undefined;
    let validation: ResponseValidationResult<T>;
    try {
      validation = request.responseSchema.validate(cached.output);
    } catch {
      return undefined;
    }
    if (!validation.success) return undefined;
    const data = validation.value;
    const confidence = confidenceOf(data);
    const run = await this.prisma.aiRun.create({
      data: {
        itemId: request.itemId,
        sellerId: request.sellerId,
        task: request.task,
        provider: provider.id,
        requestedModel: cached.model,
        actualModel: cached.model,
        status: "cached",
        inputHash,
        input: persistedInput(input, dataClass),
        output: data as Prisma.InputJsonValue,
        confidence,
        completedAt: new Date(),
      },
    });
    return {
      data,
      provider: provider.id,
      model: cached.model,
      requestedModel: cached.model,
      runId: run.id,
      cached: true,
      fallbackUsed: false,
      confidence,
    };
  }

  private async availableModelIdsFor(
    provider: ProviderRuntime,
    force = false,
    deadlineAt?: number,
    useLiveCatalogue = false,
  ) {
    if (provider.staticModelIds?.length && !useLiveCatalogue)
      return new Set(
        provider.staticModelIds.map((modelId) =>
          provider.normalizeCatalogueModelId(modelId),
        ),
      );
    const cached = this.catalogues.get(provider.id);
    if (!force && cached && cached.expiresAt > Date.now()) return cached.models;
    const inFlight = this.catalogueRequests.get(provider.id);
    if (!force && inFlight) return inFlight;
    const request = this.fetchCatalogue(provider, deadlineAt).finally(() => {
      this.catalogueRequests.delete(provider.id);
    });
    this.catalogueRequests.set(provider.id, request);
    return request;
  }

  private async fetchCatalogue(
    provider: ProviderRuntime,
    deadlineAt?: number,
  ): Promise<Set<string> | undefined> {
    const configuredTimeout = Number(
      process.env.AI_CATALOG_TIMEOUT_MS ?? 5_000,
    );
    const catalogueTimeout = Math.max(
      500,
      Math.min(
        Number.isFinite(configuredTimeout) ? configuredTimeout : 5_000,
        15_000,
      ),
    );
    const remainingMs = deadlineAt
      ? Math.max(1, deadlineAt - Date.now())
      : catalogueTimeout;
    const allCredentialIds = provider.credentialIds();
    const credentialIds = allCredentialIds.filter((credentialId) =>
      this.credentialReady(provider.id, credentialId),
    );
    const models = new Set<string>();
    let catalogueSucceeded = false;
    let lastCredentialError: ModelCallError | undefined;
    for (const credentialId of credentialIds) {
      // A previous alias can place its entire documented quota group into
      // cooldown. Re-check here because credentialIds is an initial snapshot.
      if (!this.credentialReady(provider.id, credentialId)) continue;
      try {
        const response = await fetch(provider.catalogueUrl, {
          headers: provider.headers(false, undefined, credentialId),
          redirect: "error",
          signal: AbortSignal.timeout(Math.min(catalogueTimeout, remainingMs)),
        });
        const text = await response.text().catch(() => "");
        if (!response.ok) {
          const error = this.responseError(
            provider,
            response.status,
            text,
            response.headers,
          );
          if (
            this.shouldFailoverCredential(
              provider,
              error,
              allCredentialIds.length,
            )
          ) {
            this.cooldownCredentialScope(
              provider,
              credentialId,
              allCredentialIds,
              error,
            );
            lastCredentialError = error;
            continue;
          }
          throw error;
        }
        if (!text.trim()) throw new Error("empty catalogue");
        const payload = JSON.parse(text) as unknown;
        for (const modelId of provider.extractCatalogueModelIds(payload))
          models.add(provider.normalizeCatalogueModelId(modelId));
        if (models.size === 0) {
          for (const modelId of provider.catalogueFallbackModelIds ?? [])
            models.add(provider.normalizeCatalogueModelId(modelId));
        }
        catalogueSucceeded = true;
        this.clearCredentialCooldown(provider.id, credentialId);
      } catch (error) {
        const normalized = this.normalizeError(error);
        if (
          this.shouldFailoverCredential(
            provider,
            normalized,
            allCredentialIds.length,
          )
        ) {
          this.cooldownCredentialScope(
            provider,
            credentialId,
            allCredentialIds,
            normalized,
          );
          lastCredentialError = normalized;
          continue;
        }
        // A successful alias already proved that the provider catalogue is
        // usable for this runtime. Do not let a later account-specific fetch
        // place the whole provider into cooldown while returning that result.
        if (normalized.providerWide && !catalogueSucceeded)
          await this.updateProviderFailure(provider.id, normalized);
        break;
      }
    }
    if (catalogueSucceeded) {
      const configuredTtl = Number(
        process.env.AI_CATALOG_REFRESH_INTERVAL_MS ?? 6 * 60 * 60_000,
      );
      const ttl = Math.max(
        60_000,
        Number.isFinite(configuredTtl) ? configuredTtl : 6 * 60 * 60_000,
      );
      this.catalogues.set(provider.id, {
        expiresAt: Date.now() + ttl,
        models,
        evidence: "live_catalogue",
      });
      return models;
    }

    // A provider catalogue is the normal source of truth.  A short network
    // outage must not take down an explicitly configured production route,
    // though.  Operators can opt in to a narrowly scoped fallback list per
    // provider.  The fallback is never inferred from a wildcard route and is
    // therefore still fail-closed for unknown models.
    const configuredFallbackEnabled =
      process.env.AI_ALLOW_CONFIGURED_CATALOGUE_FALLBACK?.trim().toLowerCase() ===
      "true";
    const configuredFallbackModels = configuredFallbackEnabled
      ? (process.env[
          `AI_${provider.id.toUpperCase()}_CATALOGUE_FALLBACK_MODELS`
        ] ?? "")
          .split(/[|,]/)
          .map((modelId) => modelId.trim())
          .filter(Boolean)
          .map((modelId) => provider.normalizeCatalogueModelId(modelId))
          .filter((modelId) =>
            provider.catalogueFallbackModelIds?.includes(modelId),
          )
      : [];
    if (configuredFallbackModels.length > 0) {
      const fallbackModels = new Set(configuredFallbackModels);
      const configuredTtl = Number(
        process.env.AI_CATALOG_REFRESH_INTERVAL_MS ?? 6 * 60 * 60_000,
      );
      const ttl = Math.max(
        60_000,
        Number.isFinite(configuredTtl) ? configuredTtl : 6 * 60 * 60_000,
      );
      this.catalogues.set(provider.id, {
        expiresAt: Date.now() + ttl,
        models: fallbackModels,
        evidence: "configured_fallback",
      });
      this.logger.warn(
        `Using configured AI catalogue fallback for ${provider.id}: ${[
          ...fallbackModels,
        ].join(", ")}`,
      );
      return fallbackModels;
    }

    if (lastCredentialError && allCredentialIds.length > 1)
      await this.updateProviderFailure(
        provider.id,
        this.allCredentialsUnavailable(provider, lastCredentialError),
      );
    const configuredTtl = Number(
      process.env.AI_CATALOG_NEGATIVE_CACHE_MS ?? 60_000,
    );
    const ttl = Math.max(
      1_000,
      Number.isFinite(configuredTtl) ? configuredTtl : 60_000,
    );
    this.catalogues.set(provider.id, {
      expiresAt: Date.now() + ttl,
      models: undefined,
      evidence: "catalogue_unavailable",
    });
    return undefined;
  }

  private retryPolicyFor(provider: ProviderRuntime) {
    if (provider.id === "zhipu") {
      return { maxRateLimitRetries: 0, maxTransientRetries: 0 };
    }
    const configured = process.env.AI_HTTP_RETRIES;
    const parsed = configured !== undefined ? Number(configured) : 2;
    const maxTransientRetries = Number.isFinite(parsed)
      ? Math.max(0, Math.min(2, Math.floor(parsed)))
      : 2;
    return {
      maxRateLimitRetries: 1,
      maxTransientRetries,
    };
  }

  private rateLimitRetryDelayMs(headers?: Headers) {
    const configured = Number(process.env.AI_429_RETRY_DELAY_MS);
    if (Number.isFinite(configured) && configured >= 0) {
      return Math.min(Math.floor(configured), 120_000);
    }
    const retryAfterMs = headers
      ? durationMilliseconds(headers.get("retry-after"))
      : undefined;
    if (retryAfterMs !== undefined && retryAfterMs >= 1_000) {
      return Math.min(Math.floor(retryAfterMs), 120_000);
    }
    return DEFAULT_RATE_LIMIT_RETRY_DELAY_MS;
  }

  private syncGlobalAdmissionSwitches(
    switches: ReturnType<typeof readAiOpsSwitches>,
  ) {
    if (typeof this.globalAdmission.applyOpsSwitches === "function") {
      this.globalAdmission.applyOpsSwitches(switches);
      return;
    }
    this.globalAdmission.setBackgroundMaxConcurrency(
      switches.backgroundMaxConcurrency,
    );
    this.globalAdmission.setBackgroundRpmLimit(switches.backgroundRpmLimit);
    this.globalAdmission.setIdleSlotBorrowEnabled(
      switches.idleSlotBorrowEnabled,
    );
  }

  private recordDeadlineBudgetEvent(event: {
    atMs: number;
    task?: AiTask;
    queueWaitMs: number;
    executionBudgetMs: number;
    executionUsedMs: number;
    refreshed: boolean;
    timeoutPhase?: "queue_wait" | "execution";
  }) {
    this.deadlineBudgetEvents.push({
      atMs: event.atMs,
      kind: deadlineBudgetKindForTask(event.task),
      queueWaitMs: Math.max(0, Math.round(event.queueWaitMs)),
      executionBudgetMs: Math.max(0, Math.round(event.executionBudgetMs)),
      executionUsedMs: Math.max(0, Math.round(event.executionUsedMs)),
      refreshed: event.refreshed,
      ...(event.timeoutPhase ? { timeoutPhase: event.timeoutPhase } : {}),
    });
    const cutoff = event.atMs - DEADLINE_BUDGET_WINDOW_MS;
    while (
      this.deadlineBudgetEvents.length > 0 &&
      this.deadlineBudgetEvents[0]!.atMs < cutoff
    ) {
      this.deadlineBudgetEvents.shift();
    }
    if (this.deadlineBudgetEvents.length > MAX_DEADLINE_BUDGET_EVENTS) {
      this.deadlineBudgetEvents.splice(
        0,
        this.deadlineBudgetEvents.length - MAX_DEADLINE_BUDGET_EVENTS,
      );
    }
  }

  deadlineBudgetSnapshot(
    nowMs = Date.now(),
    env: Record<string, string | undefined> = process.env,
  ): GatewayDeadlineBudgetStats15m {
    const cutoff = nowMs - DEADLINE_BUDGET_WINDOW_MS;
    while (
      this.deadlineBudgetEvents.length > 0 &&
      this.deadlineBudgetEvents[0]!.atMs < cutoff
    ) {
      this.deadlineBudgetEvents.shift();
    }
    const switches = readAiOpsSwitches(env);
    const defaultQueueWaitBudgetMs = parseBoundedMs(
      env.AI_GATEWAY_QUEUE_BUDGET_MS,
      MEGASEEK_GATEWAY_QUEUE_BUDGET_MS,
      5_000,
      210_000,
    );
    const realtimeQueueWaitBudgetMs = parseBoundedMs(
      env.AI_GATEWAY_REALTIME_QUEUE_BUDGET_MS,
      MEGASEEK_GATEWAY_REALTIME_QUEUE_BUDGET_MS,
      2_000,
      60_000,
    );
    const executionHeadroomMs = parseBoundedMs(
      env.AI_GATEWAY_EXECUTION_HEADROOM_MS,
      MEGASEEK_GATEWAY_EXECUTION_HEADROOM_MS,
      0,
      30_000,
    );
    const totalDeadlineCeilingMs = parseBoundedMs(
      env.AI_GATEWAY_TOTAL_DEADLINE_CEILING_MS,
      MEGASEEK_GATEWAY_TOTAL_DEADLINE_CEILING_MS,
      60_000,
      345_000,
    );

    const samples = this.deadlineBudgetEvents;
    let refreshedExecutionDeadlines15m = 0;
    let queueDeadlineTimeouts15m = 0;
    let executionDeadlineTimeouts15m = 0;
    let queueSum = 0;
    let maxQueue = 0;
    let execBudgetSum = 0;
    let execUsedSum = 0;
    let execUsedCount = 0;
    let utilSum = 0;
    let utilCount = 0;
    const queueWaits: number[] = [];

    type KindQueueAcc = {
      samples: number;
      queueTimeouts: number;
      execTimeouts: number;
      queueSum: number;
      maxQueue: number;
      queueWaits: number[];
      execUsedSum: number;
      execUsedCount: number;
    };
    const kindAccs = {} as Record<DeadlineBudgetKindKey, KindQueueAcc>;
    for (const k of DEADLINE_BUDGET_KIND_KEYS) {
      kindAccs[k] = {
        samples: 0,
        queueTimeouts: 0,
        execTimeouts: 0,
        queueSum: 0,
        maxQueue: 0,
        queueWaits: [],
        execUsedSum: 0,
        execUsedCount: 0,
      };
    }

    for (const ev of samples) {
      if (ev.refreshed) refreshedExecutionDeadlines15m += 1;
      if (ev.timeoutPhase === "queue_wait") queueDeadlineTimeouts15m += 1;
      if (ev.timeoutPhase === "execution") executionDeadlineTimeouts15m += 1;
      queueSum += ev.queueWaitMs;
      if (ev.queueWaitMs > maxQueue) maxQueue = ev.queueWaitMs;
      queueWaits.push(ev.queueWaitMs);
      execBudgetSum += ev.executionBudgetMs;
      if (ev.executionUsedMs > 0) {
        execUsedSum += ev.executionUsedMs;
        execUsedCount += 1;
        if (ev.executionBudgetMs > 0) {
          utilSum += Math.min(1.5, ev.executionUsedMs / ev.executionBudgetMs);
          utilCount += 1;
        }
      }
      const ka = kindAccs[ev.kind] ?? kindAccs.other;
      ka.samples += 1;
      if (ev.timeoutPhase === "queue_wait") ka.queueTimeouts += 1;
      if (ev.timeoutPhase === "execution") ka.execTimeouts += 1;
      ka.queueSum += ev.queueWaitMs;
      if (ev.queueWaitMs > ka.maxQueue) ka.maxQueue = ev.queueWaitMs;
      ka.queueWaits.push(ev.queueWaitMs);
      if (ev.executionUsedMs > 0) {
        ka.execUsedSum += ev.executionUsedMs;
        ka.execUsedCount += 1;
      }
    }
    queueWaits.sort((a, b) => a - b);
    const p95QueueWaitMs =
      queueWaits.length > 0
        ? queueWaits[Math.min(queueWaits.length - 1, Math.ceil(queueWaits.length * 0.95) - 1)]!
        : null;

    const byKind = {} as Record<DeadlineBudgetKindKey, DeadlineBudgetKindStats15m>;
    for (const k of DEADLINE_BUDGET_KIND_KEYS) {
      const ka = kindAccs[k];
      ka.queueWaits.sort((a, b) => a - b);
      byKind[k] = {
        samples15m: ka.samples,
        queueDeadlineTimeouts15m: ka.queueTimeouts,
        executionDeadlineTimeouts15m: ka.execTimeouts,
        avgQueueWaitMs: ka.samples > 0 ? Math.round(ka.queueSum / ka.samples) : null,
        p95QueueWaitMs:
          ka.queueWaits.length > 0
            ? ka.queueWaits[
                Math.min(ka.queueWaits.length - 1, Math.ceil(ka.queueWaits.length * 0.95) - 1)
              ]!
            : null,
        maxQueueWaitMs: ka.samples > 0 ? ka.maxQueue : null,
        avgExecutionUsedMs:
          ka.execUsedCount > 0 ? Math.round(ka.execUsedSum / ka.execUsedCount) : null,
      };
    }

    return {
      windowSeconds: Math.round(DEADLINE_BUDGET_WINDOW_MS / 1_000),
      splitEnabled: switches.deadlineBudgetSplitEnabled,
      defaultQueueWaitBudgetMs,
      realtimeQueueWaitBudgetMs,
      executionHeadroomMs,
      totalDeadlineCeilingMs,
      samples15m: samples.length,
      refreshedExecutionDeadlines15m,
      queueDeadlineTimeouts15m,
      executionDeadlineTimeouts15m,
      avgQueueWaitMs:
        samples.length > 0 ? Math.round(queueSum / samples.length) : null,
      p95QueueWaitMs,
      maxQueueWaitMs: samples.length > 0 ? maxQueue : null,
      avgExecutionBudgetMs:
        samples.length > 0 ? Math.round(execBudgetSum / samples.length) : null,
      avgExecutionUsedMs:
        execUsedCount > 0 ? Math.round(execUsedSum / execUsedCount) : null,
      avgExecutionBudgetUtilization:
        utilCount > 0 ? Number((utilSum / utilCount).toFixed(4)) : null,
      byKind,
    };
  }

  private async acquireGlobalAdmissionLease(
    provider: AiProvider,
    priority: AiRequestPriority,
    quotaState: GatewayQuotaState,
    deadlineAt: number,
    leaseMs?: number,
    estimatedTokens?: number,
  ): Promise<GlobalAdmissionLease | undefined> {
    if (provider !== "megaseek") return undefined;
    const switches = readAiOpsSwitches();
    this.syncGlobalAdmissionSwitches(switches);
    for (;;) {
      const now = Date.now();
      if (now >= deadlineAt) throw this.deadlineError();
      const decision = await this.globalAdmission.tryAcquire({
        priority,
        quotaState,
        ...(leaseMs !== undefined ? { leaseMs } : {}),
        ...(estimatedTokens !== undefined ? { estimatedTokens } : {}),
      });
      if (decision.granted) return decision.lease;
      if (decision.reason === "redis_unavailable") {
        throw new ModelCallError(
          "全局 Redis 准入不可用，已按安全策略暂停外发",
          "AI_ADMISSION_REDIS_UNAVAILABLE",
          false,
          true,
        );
      }
      if (decision.reason === "quota_stopped") {
        throw new ModelCallError(
          "MegaSeek 当日额度已触发停止线，后台任务暂停",
          "QUOTA_BACKGROUND_STOPPED",
          false,
          false,
        );
      }
      const isConcurrencyFull =
        decision.reason === "concurrency_full" ||
        decision.reason === "background_concurrency_full";
      const waitCap = isConcurrencyFull
        ? Math.min(decision.waitMs, 50)
        : decision.waitMs;
      if (now + waitCap >= deadlineAt) throw this.deadlineError();
      const boundedWait = Math.min(waitCap, Math.max(1, deadlineAt - now));
      if (
        isConcurrencyFull &&
        typeof this.globalAdmission.waitForLeaseRelease === "function"
      ) {
        // R15: Event-driven wakeup on in-process lease release (0ms handoff),
        // with boundedWait fallback for cross-replica Redis lease release.
        await this.globalAdmission.waitForLeaseRelease(boundedWait);
      } else {
        const sleepStartMs = Date.now();
        await sleep(boundedWait);
        if (decision.reason === "pacing_spacing") {
          const waitedMs = Math.max(1, Date.now() - sleepStartMs);
          this.globalAdmission.recordPacingWait?.(waitedMs, Date.now());
        }
      }
    }
  }

  private async callModel(
    provider: ProviderRuntime,
    model: string,
    request: AiGatewayRequest,
    priority: AiRequestPriority,
    quotaState: GatewayQuotaState,
    candidateDeadlineAt: number,
    gatewayDeadlineAt: number,
    deadlineBudget: GatewayDeadlineBudget,
    onDispatched?: () => void,
  ) {
    // K02 unbypassable egress check right before shaping/dispatching to upstream
    const egressCheck = evaluateExternalEgress({
      provider: provider.id,
      task: request.task,
      dataClass: request.dataClass ?? "user_private",
      messages: request.messages,
      imageUrls: request.imageUrls,
    });
    if (!egressCheck.allowed) {
      throw new ModelCallError(
        egressCheck.reason,
        "AI_GATEWAY_DATA_POLICY_BLOCKED",
        false,
        true,
      );
    }

    const messages: Array<Record<string, unknown>> =
      egressCheck.sanitizedMessages.map((message) => ({ ...message }));
    if (request.imageUrls?.length && modelAcceptsImages(provider.id, model)) {
      const lastUser = [...messages]
        .reverse()
        .find((message) => message.role === "user");
      if (lastUser) {
        const text = String(lastUser.content ?? "");
        lastUser.content = [
          { type: "text", text },
          ...request.imageUrls.map((url) => ({
            type: "image_url",
            image_url: { url },
          })),
        ];
      }
    }

    const retryPolicy = this.retryPolicyFor(provider);
    const allCredentialIds = provider.credentialIds(request.task);
    const credentialIds = allCredentialIds.filter((credentialId) =>
      this.credentialReady(provider.id, credentialId),
    );
    if (!credentialIds.length) throw this.allCredentialsCooling(provider);
    let lastError: ModelCallError | undefined;
    for (const credentialId of credentialIds) {
      // Another credential attempted earlier in this loop may have cooled the
      // whole account/project group represented by this alias.
      if (!this.credentialReady(provider.id, credentialId)) continue;
      let moveToNextCredential = false;
      let rateLimitRetries = 0;
      let transientRetries = 0;
      for (;;) {
        const deadlineAt = Math.min(candidateDeadlineAt, gatewayDeadlineAt);
        // Acquire in-flight slot + global admission ONLY for the HTTP attempt;
        // release BEFORE any retry sleep so backoff NEVER holds concurrency slots (K04/K05).
        let pendingRetryDelayMs: number | undefined;
        let releaseLocalSlot: (() => void) | undefined;
        let globalLease: GlobalAdmissionLease | undefined;
        let timeout: ReturnType<typeof setTimeout> | undefined;
        let leaseRenewTimer: ReturnType<typeof setInterval> | undefined;
        let admissionWaitMs = 0;
        let upstreamMs = 0;
        try {
          const perAttemptTimeoutMs = deadlineBudget.splitEnabled
            ? deadlineBudget.executionBudgetMs
            : resolveModelTimeoutMs(request.task, request.timeoutMs);
          const admissionLeaseMs = Math.max(
            65_000,
            Math.min(240_000, perAttemptTimeoutMs + 15_000),
          );
          const admissionStartMs = Date.now();
          // R13 Phase 1 (Queue/Admission Wait): bounded by its own queueWaitBudgetMs
          // so queueing never steals milliseconds from upstream execution.
          const queueDeadlineAt = deadlineBudget.splitEnabled
            ? Math.min(deadlineAt, admissionStartMs + deadlineBudget.queueWaitBudgetMs)
            : deadlineAt;
          const estimatedInputChars = egressCheck.sanitizedMessages.reduce(
            (sum, m) => sum + String(m.content ?? "").length,
            0,
          );
          const estimatedRequestTokens = Math.max(
            500,
            Math.round(estimatedInputChars / 2.2) +
              Math.min(6_000, Math.round((request.maxTokens ?? 4_096) * 0.4)),
          );
          try {
            globalLease = await this.acquireGlobalAdmissionLease(
              provider.id,
              priority,
              quotaState,
              queueDeadlineAt,
              admissionLeaseMs,
              estimatedRequestTokens,
            );
            if (globalLease) {
              const renewEveryMs = Math.max(
                15_000,
                Math.floor(admissionLeaseMs / 2),
              );
              leaseRenewTimer = setInterval(() => {
                void globalLease?.renew(admissionLeaseMs).catch(() => undefined);
              }, renewEveryMs);
              leaseRenewTimer.unref?.();
            }
            releaseLocalSlot = await this.acquireProviderSlot(
              provider.id,
              priority,
              quotaState,
              queueDeadlineAt,
            );
            await this.waitForProviderRateSlot(
              provider.id,
              priority,
              quotaState,
              queueDeadlineAt,
            );
          } catch (queueError) {
            const normalizedQueueErr = this.normalizeError(queueError);
            if (normalizedQueueErr.code === "GATEWAY_DEADLINE") {
              const waitedMs = Math.max(0, Date.now() - admissionStartMs);
              this.recordDeadlineBudgetEvent({
                atMs: Date.now(),
                task: request.task,
                queueWaitMs: waitedMs,
                executionBudgetMs: perAttemptTimeoutMs,
                executionUsedMs: 0,
                refreshed: false,
                timeoutPhase: "queue_wait",
              });
              throw this.deadlineError("queue_wait");
            }
            throw queueError;
          }
          // R13 Phase 2 (Execution): refresh execution deadline at dispatch time
          // so upstream receives its full executionBudgetMs independent of queue wait.
          const dispatchStartMs = Date.now();
          admissionWaitMs = Math.max(0, dispatchStartMs - admissionStartMs);
          const remainingOverallMs = deadlineAt - dispatchStartMs;
          if (remainingOverallMs <= 0) {
            this.recordDeadlineBudgetEvent({
              atMs: dispatchStartMs,
              task: request.task,
              queueWaitMs: admissionWaitMs,
              executionBudgetMs: perAttemptTimeoutMs,
              executionUsedMs: 0,
              refreshed: false,
              timeoutPhase: "execution",
            });
            throw gatewayDeadlineAt <= dispatchStartMs
              ? this.deadlineError("execution")
              : new ModelCallError("模型请求超时", "TIMEOUT", true);
          }
          const executionDeadlineRefreshed = deadlineBudget.splitEnabled;
          const executionDeadlineAt = deadlineBudget.splitEnabled
            ? Math.min(
                deadlineAt,
                dispatchStartMs +
                  perAttemptTimeoutMs +
                  deadlineBudget.executionHeadroomMs,
              )
            : deadlineAt;
          const remainingForAttemptMs = executionDeadlineAt - dispatchStartMs;
          const timeoutMs = Math.max(
            1,
            Math.min(perAttemptTimeoutMs, remainingForAttemptMs),
          );
          const limitedByGatewayDeadline = deadlineBudget.splitEnabled
            ? candidateDeadlineAt >= gatewayDeadlineAt &&
              remainingOverallMs < perAttemptTimeoutMs
            : candidateDeadlineAt >= gatewayDeadlineAt &&
              remainingOverallMs <= perAttemptTimeoutMs;
          const controller = new AbortController();
          timeout = setTimeout(() => controller.abort(), timeoutMs);
          const upstreamStartMs = Date.now();
          try {
            const body = provider.normalizeRequestBody({
              model,
              messages,
              max_tokens: request.maxTokens,
              temperature: request.temperature ?? 0.1,
            });
            onDispatched?.();
            const response = await fetch(`${provider.apiUrl}/chat/completions`, {
              method: "POST",
              headers: provider.headers(true, request.task, credentialId),
              body: JSON.stringify(body),
              redirect: "error",
              signal: controller.signal,
            });
            const responseText = await response.text().catch(() => "");
            upstreamMs = Math.max(0, Date.now() - upstreamStartMs);
            this.recordDeadlineBudgetEvent({
              atMs: Date.now(),
              task: request.task,
              queueWaitMs: admissionWaitMs,
              executionBudgetMs: perAttemptTimeoutMs,
              executionUsedMs: upstreamMs,
              refreshed: executionDeadlineRefreshed,
            });
            const upstreamHeaders = parseUpstreamQuotaHeaders(response.headers);
            if (!response.ok) {
              const normalized = this.responseError(
                provider,
                response.status,
                responseText,
                response.headers,
              );
              if (
                provider.id === "megaseek" &&
                normalized.code === "INSUFFICIENT_QUOTA"
              ) {
                const resetAt =
                  normalized.rate.quotaResetAt ?? nextUtcDay(new Date());
                this.quotaLedger.markQuotaExhausted(resetAt);
                await this.globalAdmission
                  .setCooldown(resetAt.getTime())
                  .catch(() => undefined);
                // K04 invariant: 0 retries on insufficient_quota before UTC reset!
                throw normalized;
              }
              if (
                this.shouldFailoverCredential(
                  provider,
                  normalized,
                  allCredentialIds.length,
                )
              ) {
                this.cooldownCredentialScope(
                  provider,
                  credentialId,
                  allCredentialIds,
                  normalized,
                );
                lastError = normalized;
                moveToNextCredential = true;
                break;
              }
              if (normalized.code === "RATE_LIMIT") {
                const delayMs = this.rateLimitRetryDelayMs(response.headers);
                if (provider.id === "megaseek") {
                  const cooldownTarget =
                    process.env.AI_429_RETRY_DELAY_MS !== undefined
                      ? Date.now() + delayMs
                      : (normalized.rate.cooldownUntil?.getTime() ??
                        Date.now() + delayMs);
                  await this.globalAdmission
                    .recordRateLimitBackoff({
                      cooldownUntilMs: cooldownTarget,
                      throttleMultiplier: 0.8,
                      dropBackgroundSlot: true,
                    })
                    .catch(() => undefined);
                }
                if (rateLimitRetries < retryPolicy.maxRateLimitRetries) {
                  rateLimitRetries += 1;
                  lastError = normalized;
                  if (Date.now() + delayMs >= deadlineAt) throw normalized;
                  pendingRetryDelayMs = delayMs;
                } else {
                  throw normalized;
                }
              } else {
                const isTransient5xx = normalized.code === "PROVIDER_ERROR";
                if (
                  !normalized.retryable ||
                  (!isTransient5xx && normalized.providerWide) ||
                  transientRetries >= retryPolicy.maxTransientRetries
                )
                  throw normalized;
                transientRetries += 1;
                lastError = normalized;
                const delayMs = httpRetryDelayMs(transientRetries);
                if (Date.now() + delayMs >= deadlineAt)
                  throw deadlineAt >= gatewayDeadlineAt
                    ? this.deadlineError()
                    : new ModelCallError("模型请求超时", "TIMEOUT", true);
                pendingRetryDelayMs = delayMs;
              }
            } else {
              if (!responseText.trim())
                throw new ModelCallError(
                  "模型返回空响应体",
                  "EMPTY_RESPONSE",
                  true,
                );
              try {
                const payload = JSON.parse(responseText) as ChatPayload;
                payload.__upstreamHeaders = upstreamHeaders;
                payload.__timing = {
                  admissionWaitMs,
                  upstreamMs,
                  queueWaitBudgetMs: deadlineBudget.queueWaitBudgetMs,
                  executionBudgetMs: perAttemptTimeoutMs,
                  executionDeadlineRefreshed,
                };
                this.clearCredentialCooldown(provider.id, credentialId);
                if (provider.id === "megaseek") {
                  const actualUsageTokens =
                    typeof payload.usage?.total_tokens === "number" &&
                    payload.usage.total_tokens > 0
                      ? payload.usage.total_tokens
                      : (payload.usage?.prompt_tokens ?? 0) +
                        (payload.usage?.completion_tokens ?? 0);
                  if (actualUsageTokens > 0) {
                    this.globalAdmission.recordTokenUsage?.(
                      actualUsageTokens,
                      Date.now(),
                      globalLease?.leaseId,
                    );
                  }
                  const recovery = this.globalAdmission.recordSuccess(
                    Date.now(),
                    { leaseId: globalLease?.leaseId },
                  );
                  if (recovery.steppedUp) {
                    this.logger.log(
                      `Global AI admission recovered on clean successes: rateMultiplier=${recovery.rateMultiplier}, backgroundSlotPenalty=${recovery.backgroundSlotPenalty}`,
                    );
                  }
                }
                return payload;
              } catch {
                throw new ModelCallError(
                  "模型返回了无法解析的响应体",
                  "INVALID_PROVIDER_JSON",
                  true,
                );
              }
            }
          } catch (error) {
            const abortedAtGatewayBoundary =
              error instanceof Error &&
              (error.name === "AbortError" || error.name === "TimeoutError") &&
              limitedByGatewayDeadline;
            const hitExecutionDeadline =
              Date.now() >= gatewayDeadlineAt || abortedAtGatewayBoundary;
            if (upstreamMs === 0) {
              upstreamMs = Math.max(0, Date.now() - upstreamStartMs);
              this.recordDeadlineBudgetEvent({
                atMs: Date.now(),
                task: request.task,
                queueWaitMs: admissionWaitMs,
                executionBudgetMs: perAttemptTimeoutMs,
                executionUsedMs: upstreamMs,
                refreshed: executionDeadlineRefreshed,
                ...(hitExecutionDeadline ? { timeoutPhase: "execution" } : {}),
              });
            }
            const normalized = hitExecutionDeadline
              ? this.deadlineError("execution")
              : this.normalizeError(error);
            if (
              this.shouldFailoverCredential(
                provider,
                normalized,
                allCredentialIds.length,
              )
            ) {
              this.cooldownCredentialScope(
                provider,
                credentialId,
                allCredentialIds,
                normalized,
              );
              lastError = normalized;
              moveToNextCredential = true;
              break;
            }
            if (normalized.code === "RATE_LIMIT") {
              if (rateLimitRetries < retryPolicy.maxRateLimitRetries) {
                rateLimitRetries += 1;
                lastError = normalized;
                const delayMs = this.rateLimitRetryDelayMs();
                if (Date.now() + delayMs >= deadlineAt) throw normalized;
                pendingRetryDelayMs = delayMs;
              } else {
                throw normalized;
              }
            } else {
              const isTransient5xx = normalized.code === "PROVIDER_ERROR";
              // R6: Never repeat an identical oversized background batch after TIMEOUT;
              // return TIMEOUT immediately so executeSplittableBatch splits it in half
              // instead of burning 3x90s into GATEWAY_DEADLINE_EXCEEDED.
              const skipBackgroundTimeoutRetry =
                priority === "background" && normalized.code === "TIMEOUT";
              if (
                skipBackgroundTimeoutRetry ||
                !normalized.retryable ||
                (!isTransient5xx && normalized.providerWide) ||
                transientRetries >= retryPolicy.maxTransientRetries
              )
                throw normalized;
              transientRetries += 1;
              lastError = normalized;
              const delayMs = httpRetryDelayMs(transientRetries);
              if (Date.now() + delayMs >= candidateDeadlineAt)
                throw candidateDeadlineAt >= gatewayDeadlineAt
                  ? this.deadlineError()
                  : new ModelCallError("模型请求超时", "TIMEOUT", true);
              pendingRetryDelayMs = delayMs;
            }
          }
        } finally {
          if (timeout) clearTimeout(timeout);
          if (leaseRenewTimer) clearInterval(leaseRenewTimer);
          releaseLocalSlot?.();
          await globalLease?.release();
        }
        if (pendingRetryDelayMs !== undefined) {
          await sleep(pendingRetryDelayMs);
          continue;
        }
      }
      if (moveToNextCredential) continue;
    }
    if (lastError && allCredentialIds.length > 1)
      throw this.allCredentialsUnavailable(provider, lastError);
    throw lastError ?? new ModelCallError("未知模型错误", "UNKNOWN", false);
  }

  private credentialStateKey(provider: AiProvider, credentialId: string) {
    if (!/^[a-z0-9_-]+$/i.test(credentialId))
      throw new Error("Invalid credential alias");
    return `${provider}:${credentialId}`;
  }

  private credentialReady(provider: AiProvider, credentialId: string) {
    const key = this.credentialStateKey(provider, credentialId);
    const state = this.credentialCooldowns.get(key);
    if (!state) return true;
    if (state.until > Date.now()) return false;
    this.credentialCooldowns.delete(key);
    return true;
  }

  private cooldownCredential(
    provider: AiProvider,
    credentialId: string,
    error: ModelCallError,
  ) {
    const fallback =
      error.code === "AUTH" || error.code === "CREDITS"
        ? 30 * 60_000
        : 5 * 60_000;
    const until = Math.max(
      Date.now() + fallback,
      error.rate.cooldownUntil?.getTime() ?? 0,
    );
    this.credentialCooldowns.set(
      this.credentialStateKey(provider, credentialId),
      { code: error.code, until },
    );
  }

  private cooldownCredentialScope(
    provider: ProviderRuntime,
    credentialId: string,
    credentialIds: readonly string[],
    error: ModelCallError,
  ) {
    const quotaGroupFailure =
      !error.providerWide &&
      (error.code === "CREDITS" || error.code === "RATE_LIMIT");
    const failedGroup = this.credentialQuotaGroup(provider, credentialId);
    const affectedCredentialIds = quotaGroupFailure
      ? credentialIds.filter(
          (candidateId) =>
            this.credentialQuotaGroup(provider, candidateId) === failedGroup,
        )
      : [credentialId];
    for (const affectedCredentialId of affectedCredentialIds)
      this.cooldownCredential(provider.id, affectedCredentialId, error);
  }

  private clearCredentialCooldown(provider: AiProvider, credentialId: string) {
    this.credentialCooldowns.delete(
      this.credentialStateKey(provider, credentialId),
    );
  }

  private shouldFailoverCredential(
    provider: ProviderRuntime,
    error: ModelCallError,
    credentialCount: number,
  ) {
    if (credentialCount < 2) return false;
    if (error.code === "AUTH") return true;
    if (
      (error.code !== "CREDITS" && error.code !== "RATE_LIMIT") ||
      error.providerWide
    )
      return false;
    // Quota failures may move only to a separately documented account/project
    // group. Multiple aliases inside one group must never bypass a shared pool.
    return this.hasIndependentCredentialQuotaGroups(provider);
  }

  private hasIndependentCredentialQuotaGroups(provider: ProviderRuntime) {
    return (
      new Set(
        provider
          .credentialIds()
          .map((credentialId) =>
            this.credentialQuotaGroup(provider, credentialId),
          ),
      ).size > 1
    );
  }

  private credentialQuotaGroup(
    provider: ProviderRuntime,
    credentialId: string,
  ) {
    return (
      provider.credentialQuotaGroup?.(credentialId) ??
      (provider.quotaScope === "credential" ? credentialId : "shared")
    );
  }

  private credentialRecoveryAt(provider: AiProvider) {
    const prefix = `${provider}:`;
    const recoveries = [...this.credentialCooldowns.entries()]
      .filter(
        ([key, state]) => key.startsWith(prefix) && state.until > Date.now(),
      )
      .map(([, state]) => state.until);
    return recoveries.length ? Math.min(...recoveries) : undefined;
  }

  private allCredentialsCooling(provider: ProviderRuntime) {
    const recoveryAt = this.credentialRecoveryAt(provider.id);
    return new ModelCallError(
      `${provider.label} 的可用凭据正在冷却中`,
      "CREDENTIAL_COOLDOWN",
      false,
      true,
      {
        cooldownUntil: recoveryAt ? new Date(recoveryAt) : undefined,
      },
    );
  }

  private allCredentialsUnavailable(
    provider: ProviderRuntime,
    cause: ModelCallError,
  ) {
    const recoveryAt = this.credentialRecoveryAt(provider.id);
    return new ModelCallError(
      `${provider.label} 的全部可用凭据暂时不可用`,
      cause.code,
      cause.retryable,
      true,
      {
        ...cause.rate,
        cooldownUntil: recoveryAt
          ? new Date(recoveryAt)
          : cause.rate.cooldownUntil,
      },
    );
  }

  private responseError(
    provider: ProviderRuntime,
    status: number,
    responseText: string,
    headers: Headers,
  ) {
    if (status === 401 || status === 403)
      return new ModelCallError(
        `${provider.label} 凭据未通过验证或无权访问`,
        "AUTH",
        false,
        true,
      );
    if (status === 402)
      return new ModelCallError(
        `${provider.label} 账户额度不足`,
        "CREDITS",
        false,
        !this.hasIndependentCredentialQuotaGroups(provider),
      );
    if (
      status === 404 ||
      (status === 400 &&
        /(?:invalid|unknown|not found).{0,30}model/i.test(responseText))
    )
      return new ModelCallError(
        `${provider.label} 当前目录中没有该模型`,
        "MODEL_NOT_AVAILABLE",
        false,
      );
    if (
      status === 400 &&
      /(?:unsupported|does not support|capabilit)/i.test(responseText)
    )
      return new ModelCallError(
        `${provider.label} 当前模型不支持所需能力`,
        "MODEL_CAPABILITY",
        false,
      );
    if (status === 429) {
      // K04: Split HTTP 429 into insufficient_quota (hard stop until UTC reset,
      // 0 retries) vs rate_limit_error (Retry-After + positive jitter) vs unknown_429.
      const classified = classify429Response({ responseText, headers });
      const providerWide = provider.quotaScope !== "credential";
      const parsedQuota = parseUpstreamQuotaHeaders(headers);
      if (classified.kind === "insufficient_quota") {
        return new ModelCallError(
          `${provider.label} 当日免费额度已耗尽，停止外发直至 UTC 重置`,
          "INSUFFICIENT_QUOTA",
          false,
          true,
          {
            cooldownUntil: classified.cooldownUntil,
            quotaResetAt: classified.quotaResetAt,
            remainingTokens: 0,
            remainingRequests: finiteInteger(
              firstHeader(headers, [
                "x-ratelimit-remaining-requests",
                "x-ratelimit-remaining-requests-day",
              ]),
            ),
          },
        );
      }
      if (classified.kind === "unknown_429") {
        return new ModelCallError(
          `${provider.label} 返回未知类型 429，已保守暂停核对`,
          "UNKNOWN_RATE_LIMIT",
          false,
          providerWide,
          {
            cooldownUntil: classified.cooldownUntil,
            quotaResetAt: parsedQuota.quotaResetAt,
            remainingTokens: parsedQuota.quotaRemaining,
          },
        );
      }
      return new ModelCallError(
        `${provider.label} 请求频率触发限流（rate_limit_error）`,
        "RATE_LIMIT",
        false,
        providerWide,
        {
          cooldownUntil: classified.cooldownUntil,
          quotaResetAt: parsedQuota.quotaResetAt,
          remainingRequests: finiteInteger(
            firstHeader(headers, [
              "x-ratelimit-remaining-requests",
              "x-ratelimit-remaining-requests-day",
              "x-ratelimit-remaining-requests-month",
            ]),
          ),
          remainingTokens:
            parsedQuota.quotaRemaining ??
            finiteInteger(
              firstHeader(headers, [
                "x-ratelimit-remaining-tokens",
                "x-ratelimit-remaining-tokens-minute",
                "x-ratelimit-remaining-tokens-day",
              ]),
            ),
        },
      );
    }
    const code = status >= 500 ? "PROVIDER_ERROR" : `HTTP_${status}`;
    if (status >= 500) {
      const configured = Number(
        process.env.AI_PROVIDER_5XX_COOLDOWN_MS ?? 15 * 60_000,
      );
      const cooldownMs = Math.max(
        60_000,
        Math.min(
          Number.isFinite(configured) ? configured : 15 * 60_000,
          24 * 60 * 60_000,
        ),
      );
      return new ModelCallError(
        `${provider.label} 服务端暂时不可用`,
        code,
        true,
        status === 502 || status === 503 || status === 504,
        { cooldownUntil: new Date(Date.now() + cooldownMs) },
      );
    }
    return new ModelCallError(
      `${provider.label} 请求失败（${code}）`,
      code,
      status >= 500,
    );
  }

  private normalizeError(error: unknown) {
    if (error instanceof ModelCallError) return error;
    if (
      error instanceof Error &&
      (error.name === "AbortError" || error.name === "TimeoutError")
    )
      return new ModelCallError("模型请求超时", "TIMEOUT", true);
    return new ModelCallError("模型服务网络请求失败", "NETWORK", true);
  }

  private fairCandidateDeadline(
    deadlineAt: number,
    untriedProviders: number,
    _task: AiTask,
  ) {
    const now = Date.now();
    const remaining = Math.max(1, deadlineAt - now);
    const fairShare = Math.max(
      1,
      Math.floor(remaining / (untriedProviders + 1)),
    );
    return now + fairShare;
  }

  private async waitForProviderRateSlot(
    provider: AiProvider,
    priority: AiRequestPriority,
    quotaState: GatewayQuotaState,
    deadlineAt: number,
  ) {
    for (;;) {
      const now = Date.now();
      if (now >= deadlineAt) throw this.deadlineError();
      const attempt = this.tokenBucket.tryAcquire(priority, now, quotaState);
      if (attempt.acquired) break;
      if (now + attempt.waitMs >= deadlineAt) throw this.deadlineError();
      await sleep(attempt.waitMs);
    }

    if (provider === "zhipu") {
      const now = Date.now();
      const scheduledAt = Math.max(
        now,
        this.providerNextRequestAt.get(provider) ?? now,
      );
      if (scheduledAt >= deadlineAt) throw this.deadlineError();
      this.providerNextRequestAt.set(
        provider,
        scheduledAt + ZHIPU_REQUEST_SPACING_MS,
      );
      const delay = scheduledAt - now;
      if (delay > 0) await sleep(delay);
    }
  }

  private canStartInConcurrencyGate(
    provider: AiProvider,
    gate: ProviderConcurrencyGate,
    priority: AiRequestPriority,
    quotaState: GatewayQuotaState,
  ) {
    const limit = concurrencyLimitForProvider(provider);
    if (gate.active >= limit) return false;
    if (provider === "megaseek" && priority === "background") {
      const switches = readAiOpsSwitches();
      this.syncGlobalAdmissionSwitches(switches);
      const limits = this.globalAdmission.effectiveLimits(quotaState);
      const hasNonBgActive = gate.active > gate.activeBackground;
      const baseBgCap =
        quotaState === "degraded"
          ? MEGASEEK_DEGRADED_BACKGROUND_MAX_CONCURRENCY
          : Math.min(
              limits.backgroundMaxConcurrency,
              MEGASEEK_BACKGROUND_MAX_CONCURRENCY,
              Math.max(1, limit - 1),
            );
      const allowedBg = hasNonBgActive
        ? baseBgCap
        : Math.min(limit, limits.effectiveBgConcurrency);
      return gate.activeBackground < allowedBg;
    }
    return true;
  }

  private priorityRank(priority: AiRequestPriority) {
    return priority === "realtime" ? 0 : priority === "high" ? 1 : 2;
  }

  private acquireProviderSlot(
    provider: AiProvider,
    priority: AiRequestPriority,
    quotaState: GatewayQuotaState,
    deadlineAt: number,
  ): Promise<() => void> {
    if (provider === "megaseek" && priority === "realtime") {
      this.globalAdmission.recordRealtimeActivity();
    }
    let gate = this.providerConcurrencyGates.get(provider);
    if (!gate) {
      gate = { active: 0, activeBackground: 0, waiters: [] };
      this.providerConcurrencyGates.set(provider, gate);
    }
    if (this.canStartInConcurrencyGate(provider, gate, priority, quotaState)) {
      gate.active += 1;
      if (priority === "background") gate.activeBackground += 1;
      return Promise.resolve(
        this.providerSlotRelease(provider, gate, priority),
      );
    }
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) return Promise.reject(this.deadlineError());
    return new Promise<() => void>((resolve, reject) => {
      const waiter: ProviderSlotWaiter = {
        priority,
        quotaState,
        resolve,
        reject,
        timer: setTimeout(() => {
          const index = gate!.waiters.indexOf(waiter);
          if (index >= 0) gate!.waiters.splice(index, 1);
          if (gate!.active === 0 && gate!.waiters.length === 0)
            this.providerConcurrencyGates.delete(provider);
          reject(this.deadlineError());
        }, remainingMs),
      };
      const rank = this.priorityRank(priority);
      const insertAt = gate!.waiters.findIndex(
        (entry) => this.priorityRank(entry.priority) > rank,
      );
      if (insertAt >= 0) gate!.waiters.splice(insertAt, 0, waiter);
      else gate!.waiters.push(waiter);
    });
  }

  private providerSlotRelease(
    provider: AiProvider,
    gate: ProviderConcurrencyGate,
    priority: AiRequestPriority,
  ) {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      gate.active = Math.max(0, gate.active - 1);
      if (priority === "background") {
        gate.activeBackground = Math.max(0, gate.activeBackground - 1);
      }
      const nextIndex = gate.waiters.findIndex((entry) =>
        this.canStartInConcurrencyGate(
          provider,
          gate,
          entry.priority,
          entry.quotaState,
        ),
      );
      if (nextIndex >= 0) {
        const [waiter] = gate.waiters.splice(nextIndex, 1);
        if (waiter) {
          clearTimeout(waiter.timer);
          gate.active += 1;
          if (waiter.priority === "background") gate.activeBackground += 1;
          waiter.resolve(
            this.providerSlotRelease(provider, gate, waiter.priority),
          );
          return;
        }
      }
      if (gate.active === 0 && gate.waiters.length === 0)
        this.providerConcurrencyGates.delete(provider);
    };
  }

  private gatewayDeadlineMs() {
    const configured = Number(process.env.AI_GATEWAY_DEADLINE_MS ?? 240_000);
    return Math.max(
      30_000,
      Math.min(Number.isFinite(configured) ? configured : 240_000, 240_000),
    );
  }

  private costPolicy(requested?: AiCostPolicy): AiCostPolicy {
    if (process.env.AI_ALLOW_PAID_MODELS?.trim().toLowerCase() !== "true")
      return "free_only";
    const configured = process.env.AI_COST_POLICY?.trim();
    const globalPolicy: AiCostPolicy =
      configured === "free_first" || configured === "paid_allowed"
        ? configured
        : "free_only";
    if (globalPolicy === "free_only" || requested === "free_only")
      return "free_only";
    if (globalPolicy === "free_first" || requested === "free_first")
      return "free_first";
    return "paid_allowed";
  }

  private async reserveProviderBudget(
    provider: ProviderRuntime,
    _model: string,
    request: AiGatewayRequest,
    runId?: string,
    priority: AiRequestPriority = resolveRequestPriority(request),
  ): Promise<{ reservation: number; quotaState: GatewayQuotaState }> {
    if (provider.id === "megaseek") {
      const policy = megaseekResourcePolicy();
      const exhausted = this.quotaLedger.isExhausted();
      if (exhausted.exhausted) {
        const resetAt = exhausted.resetAt ?? nextUtcDay(new Date());
        throw new ModelCallError(
          "MegaSeek 当日额度已耗尽，UTC 重置前禁止重试",
          "INSUFFICIENT_QUOTA",
          false,
          true,
          { cooldownUntil: resetAt, quotaResetAt: resetAt, remainingTokens: 0 },
        );
      }
      if (!policy.dailyTokenLimit)
        throw new ModelCallError(
          "MegaSeek 每日额度规则无效，AI 调用已暂停",
          "FREE_QUOTA_BUDGET",
          false,
          true,
        );
      if (!runId)
        throw new ModelCallError(
          "缺少额度预留记录",
          "FREE_QUOTA_BUDGET",
          false,
          true,
        );
      const estimated = conservativeTextTokenReservation(
        request.messages,
        request.maxTokens,
      );
      const result = await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(610092001)`;
        const day = new Date();
        day.setUTCHours(0, 0, 0, 0);
        const today = await tx.aiRun.aggregate({
          where: { quotaGroup: policy.group, startedAt: { gte: day } },
          _sum: { quotaReservation: true },
        });
        const todayUsed = Number(today._sum.quotaReservation ?? 0);
        const remaining = policy.dailyTokenLimit - todayUsed;
        const resetAt = nextUtcDay(new Date());
        const quotaState = resolveDailyQuotaState(
          todayUsed,
          policy.dailyTokenLimit,
          policy.backgroundDegradeThresholdRatio,
          policy.backgroundStopThresholdRatio,
        );
        this.lastKnownQuotaState = quotaState;
        if (priority === "background" && quotaState === "stopped") {
          throw new ModelCallError(
            "MegaSeek 当日额度已使用 95%，后台与填充任务已暂停，仅保留实时任务至 UTC 0 点重置",
            "QUOTA_BACKGROUND_STOPPED",
            false,
            false,
            {
              cooldownUntil: resetAt,
              quotaResetAt: resetAt,
              remainingTokens: Math.max(0, remaining),
            },
          );
        }
        if (estimated > remaining) {
          throw new ModelCallError(
            "MegaSeek 当日免费额度已用尽，UTC 0 点重置后恢复",
            "FREE_QUOTA_BUDGET",
            false,
            true,
            {
              cooldownUntil: resetAt,
              quotaResetAt: resetAt,
              remainingTokens: Math.max(0, remaining),
            },
          );
        }
        await tx.aiRun.update({
          where: { id: runId },
          data: { quotaReservation: estimated, quotaGroup: policy.group },
        });
        return { reservation: estimated, quotaState };
      });
      this.quotaLedger.reserve(runId, result.reservation);
      return result;
    }
    if (provider.id === "zhipu") {
      const policy = zhipuResourcePolicy();
      if (
        !Number.isFinite(policy.expiresAt.getTime()) ||
        policy.expiresAt <= new Date() ||
        !policy.tokenLimit ||
        !policy.dailyTokenLimit
      )
        throw new ModelCallError(
          "赠送资源已到期或额度规则无效，AI 调用已停止",
          "FREE_RESOURCE_EXPIRED",
          false,
          true,
        );
      if (!runId)
        throw new ModelCallError(
          "缺少额度预留记录",
          "FREE_QUOTA_BUDGET",
          false,
          true,
        );
      const estimated = conservativeTokenReservation(
        request.messages,
        request.maxTokens,
        request.imageUrls?.length ?? 0,
      );
      const reservation = await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(610092000)`;
        const day = new Date();
        day.setUTCHours(0, 0, 0, 0);
        const total = await tx.aiRun.aggregate({
          where: { quotaGroup: policy.group },
          _sum: { quotaReservation: true },
        });
        const today = await tx.aiRun.aggregate({
          where: { quotaGroup: policy.group, startedAt: { gte: day } },
          _sum: { quotaReservation: true },
        });
        const remaining = Math.min(
          policy.tokenLimit - Number(total._sum.quotaReservation ?? 0),
          policy.dailyTokenLimit - Number(today._sum.quotaReservation ?? 0),
        );
        if (estimated > remaining)
          throw new ModelCallError(
            "赠送资源的本地预算已用尽，暂停调用",
            "FREE_QUOTA_BUDGET",
            false,
            true,
            {
              cooldownUntil: nextUtcDay(new Date()),
              quotaResetAt: nextUtcDay(new Date()),
              remainingTokens: Math.max(0, remaining),
            },
          );
        await tx.aiRun.update({
          where: { id: runId },
          data: { quotaReservation: estimated, quotaGroup: policy.group },
        });
        return estimated;
      });
      return { reservation, quotaState: "normal" };
    }
    return { reservation: 0, quotaState: "normal" };
  }

  private deadlineError(phase?: "queue_wait" | "execution") {
    const message =
      phase === "queue_wait"
        ? "[QUEUE_WAIT_DEADLINE] AI Gateway queue wait deadline exceeded before dispatch"
        : phase === "execution"
          ? "[EXECUTION_DEADLINE] AI Gateway execution deadline exceeded"
          : "AI Gateway execution deadline exceeded";
    return new ModelCallError(message, "GATEWAY_DEADLINE", false);
  }

  private async providerState(
    provider: AiProvider,
  ): Promise<CooldownState | null> {
    return this.prisma.aiProviderState.findUnique({
      where: { provider },
      select: { cooldownUntil: true, lastErrorCode: true },
    });
  }

  private async modelState(
    provider: AiProvider,
    model: string,
  ): Promise<CooldownState | null> {
    return this.prisma.aiModelState.findUnique({
      where: { provider_model: { provider, model } },
      select: { cooldownUntil: true, lastErrorCode: true },
    });
  }

  private cooldownProbeIntervalMs() {
    const configured = Number(
      process.env.AI_COOLDOWN_PROBE_INTERVAL_MS ?? 60_000,
    );
    return Math.max(
      5_000,
      Math.min(Number.isFinite(configured) ? configured : 60_000, 10 * 60_000),
    );
  }

  private canProbeCooldown(key: string, state: CooldownState | null) {
    if (!state?.cooldownUntil || state.cooldownUntil <= new Date())
      return false;
    // Never use a probe to bypass a known quota/credential boundary.  The
    // persisted recovery timestamp remains authoritative for those cases.
    if (
      state.lastErrorCode &&
      NON_PROBE_COOLDOWN_CODES.has(state.lastErrorCode)
    )
      return false;
    const lastProbeAt = this.cooldownProbeAt.get(key);
    return (
      lastProbeAt === undefined ||
      Date.now() - lastProbeAt >= this.cooldownProbeIntervalMs()
    );
  }

  private markCooldownProbe(key: string) {
    this.cooldownProbeAt.set(key, Date.now());
  }

  private clearCooldownProbe(provider: AiProvider, model: string) {
    this.cooldownProbeAt.delete(`provider:${provider}`);
    this.cooldownProbeAt.delete(`model:${modelStateKey(provider, model)}`);
  }

  private async updateProviderSuccess(
    provider: AiProvider,
    attemptStartedAt: Date,
  ) {
    const updated = await this.prisma.aiProviderState.updateMany({
      where: { provider, updatedAt: { lte: attemptStartedAt } },
      data: {
        status: "online",
        cooldownUntil: null,
        quotaResetAt: null,
        lastErrorCode: null,
        consecutiveFailures: 0,
      },
    });
    if (updated.count > 0) return;
    try {
      await this.prisma.aiProviderState.create({
        data: { provider, status: "online" },
      });
    } catch (error) {
      // A newer failure state won the race after this attempt started. Preserve
      // its cooldown instead of letting this older success clear it.
      if (!isUniqueConflict(error)) throw error;
    }
  }

  private async updateProviderFailure(
    provider: AiProvider,
    error: ModelCallError,
  ) {
    const defaultCooldown =
      error.code === "FREE_RESOURCE_EXPIRED"
        ? 24 * 60 * 60_000
        : error.code === "AUTH" || error.code === "CREDITS"
          ? 30 * 60_000
          : Number(process.env.AI_PROVIDER_CIRCUIT_COOLDOWN_MS ?? 60_000);
    const cooldownUntil =
      error.rate.cooldownUntil ??
      new Date(Date.now() + Math.max(10_000, defaultCooldown));
    const update = {
      status: "cooldown",
      cooldownUntil,
      quotaResetAt: error.rate.quotaResetAt,
      remainingRequests: error.rate.remainingRequests,
      remainingTokens: error.rate.remainingTokens,
      lastErrorCode: error.code,
      consecutiveFailures: { increment: 1 },
    } satisfies Prisma.AiProviderStateUpdateManyMutationInput;
    const updated = await this.prisma.aiProviderState.updateMany({
      where: { provider },
      data: update,
    });
    if (updated.count > 0) return;
    try {
      await this.prisma.aiProviderState.create({
        data: {
          provider,
          status: "cooldown",
          cooldownUntil,
          quotaResetAt: error.rate.quotaResetAt,
          remainingRequests: error.rate.remainingRequests,
          remainingTokens: error.rate.remainingTokens,
          lastErrorCode: error.code,
          consecutiveFailures: 1,
        },
      });
    } catch (createError) {
      if (!isUniqueConflict(createError)) throw createError;
      // Another request created the row between updateMany and create. Use an
      // atomic increment so concurrent failures are all retained.
      await this.prisma.aiProviderState.updateMany({
        where: { provider },
        data: update,
      });
    }
  }

  private async recordUnavailableModel(
    provider: ProviderRuntime,
    model: string,
    request: AiGatewayRequest,
    input: Record<string, unknown>,
    inputHash: string,
    attempt: number,
    fallbackUsed: boolean,
  ) {
    const error = new ModelCallError(
      `模型当前不在 ${provider.label} 账号目录中`,
      "MODEL_NOT_AVAILABLE",
      false,
    );
    await Promise.all([
      this.prisma.aiRun.create({
        data: {
          itemId: request.itemId,
          sellerId: request.sellerId,
          task: request.task,
          provider: provider.id,
          requestedModel: model,
          status: "failed",
          inputHash,
          input: persistedInput(input, request.dataClass ?? "user_private"),
          fallbackUsed,
          attempt,
          latencyMs: 0,
          errorCode: error.code,
          errorMessage: error.message,
          completedAt: new Date(),
        },
      }),
      this.updateModelFailure(provider.id, model, request.task, error),
    ]);
  }

  private async recordCatalogueUnavailable(
    provider: ProviderRuntime,
    model: string,
    request: AiGatewayRequest,
    input: Record<string, unknown>,
    inputHash: string,
    attempt: number,
    fallbackUsed: boolean,
  ) {
    await this.prisma.aiRun.create({
      data: {
        itemId: request.itemId,
        sellerId: request.sellerId,
        task: request.task,
        provider: provider.id,
        requestedModel: model,
        status: "failed",
        inputHash,
        input: persistedInput(input, request.dataClass ?? "user_private"),
        fallbackUsed,
        attempt,
        latencyMs: 0,
        errorCode: "CATALOGUE_UNAVAILABLE",
        errorMessage: `${provider.label} 模型目录暂不可用`,
        completedAt: new Date(),
      },
    });
  }

  private async updateModelSuccess(
    provider: AiProvider,
    model: string,
    task: AiTask,
    attemptStartedAt: Date,
  ) {
    const updated = await this.prisma.aiModelState.updateMany({
      where: { provider, model, updatedAt: { lte: attemptStartedAt } },
      data: {
        role: modelRole(provider, model, task),
        configured: true,
        status: "online",
        cooldownUntil: null,
        quotaResetAt: null,
        consecutiveFailures: 0,
        lastSuccessAt: new Date(),
        lastErrorCode: null,
        lastCheckedAt: new Date(),
      },
    });
    if (updated.count > 0) return;
    try {
      await this.prisma.aiModelState.create({
        data: {
          model,
          provider,
          role: modelRole(provider, model, task),
          configured: true,
          status: "online",
          lastSuccessAt: new Date(),
        },
      });
    } catch (error) {
      // See updateProviderSuccess: a unique conflict means a newer state must
      // remain authoritative for cooldown and quota decisions.
      if (!isUniqueConflict(error)) throw error;
    }
  }

  private async updateModelFailure(
    provider: AiProvider,
    model: string,
    task: AiTask,
    error: ModelCallError,
  ) {
    // Per-request output/latency failures (INVALID_JSON, OUTPUT_SCHEMA_INVALID,
    // TIMEOUT, EMPTY_RESPONSE) must NOT place the sole primary model into a
    // long cooldown, otherwise splittable batch retries and sibling workloads
    // immediately abort with AI_GATEWAY_CAPACITY_COOLDOWN.
    const fallbackCooldown =
      error.code === "FREE_RESOURCE_EXPIRED"
        ? 24 * 60 * 60_000
        : error.code === "MODEL_NOT_AVAILABLE"
          ? 24 * 60 * 60_000
          : error.code === "MODEL_CAPABILITY"
            ? 24 * 60 * 60_000
            : error.code === "INVALID_PROVIDER_JSON"
              ? 60_000
              : error.code === "RATE_LIMIT"
                ? 5 * 60_000
                : error.code === "AUTH" || error.code === "CREDITS"
                  ? 30 * 60_000
                  : error.code === "PROVIDER_ERROR" || error.code === "NETWORK"
                    ? 60_000
                    : 0;
    const cooldownUntil =
      error.rate.cooldownUntil ??
      (fallbackCooldown ? new Date(Date.now() + fallbackCooldown) : undefined);
    const status =
      error.code === "MODEL_NOT_AVAILABLE" ? "unavailable" : "degraded";
    const now = new Date();
    const update = {
      role: modelRole(provider, model, task),
      configured: true,
      status,
      cooldownUntil,
      quotaResetAt: error.rate.quotaResetAt,
      consecutiveFailures: { increment: 1 },
      lastFailureAt: now,
      lastErrorCode: error.code,
      lastCheckedAt: now,
    } satisfies Prisma.AiModelStateUpdateManyMutationInput;
    const updated = await this.prisma.aiModelState.updateMany({
      where: { provider, model },
      data: update,
    });
    if (updated.count > 0) return;
    try {
      await this.prisma.aiModelState.create({
        data: {
          model,
          provider,
          role: modelRole(provider, model, task),
          configured: true,
          status,
          cooldownUntil,
          quotaResetAt: error.rate.quotaResetAt,
          consecutiveFailures: 1,
          lastFailureAt: now,
          lastErrorCode: error.code,
        },
      });
    } catch (createError) {
      if (!isUniqueConflict(createError)) throw createError;
      await this.prisma.aiModelState.updateMany({
        where: { provider, model },
        data: update,
      });
    }
  }

  private defaultCacheTtl(task: AiTask) {
    if (task === "market_analysis" || task === "crawler_diagnosis")
      return 60 * 60_000;
    if (task === "seller_analysis") return 6 * 60 * 60_000;
    return 30 * 24 * 60 * 60_000;
  }
}
