import { Injectable, Logger } from "@nestjs/common";
import {
  CategoryIp,
  ConditionGrade,
  ItemStatus,
  Manufacturer,
  Prisma,
  ToyType,
} from "@tokusatsu/db";
import {
  BatchTelemetryRecorder,
  classifyText,
  evaluateSurgeAndPreemption,
  extractStructuredProductFacts,
  planUnifiedBatches,
  productExtractionConfigFromEnv,
  pruneDetailTextForBatch,
  remainingUtcDaySeconds,
  unifiedBatcherConfigFromEnv,
} from "@tokusatsu/shared";
import { PrismaService } from "../prisma.service.js";
import {
  AiGatewayService,
  type GatewayQuotaState,
} from "./ai-gateway.service.js";
import { ProductAiService } from "./product-ai.service.js";
import {
  executeSplittableBatch,
  extractGatewayErrorCode,
  extractGatewayErrorDetails,
  packBatchesByBudget,
} from "./ai-batch-runner.js";
import {
  MEGASEEK_DAILY_GROUP,
  MEGASEEK_MAX_CONCURRENCY,
  MEGASEEK_MAX_OUTPUT_TOKENS,
} from "./ai-config.js";
import {
  estimateBatchOutputBudget,
  evaluateMegaseekSprintAllowance,
  megaseekSprintPolicy,
} from "./megaseek.policy.js";
import { readAiOpsSwitches } from "./ai-ops-switches.js";
import {
  buildTaskIdempotencyKey,
  commitVersionedAiResult,
  computeTaskInputDigest,
  readItemVersioningState,
  writeItemVersioningState,
} from "./ai-result-versioning.js";
import {
  MARKET_CONTENT_BRIEF_SCHEMA,
  batchDuplicateDetectionSchema,
  batchItemEnrichmentSchema,
} from "./ai-internal-response-contracts.js";

export type FillerWorkloadKind =
  | "backfill"
  | "deep_analysis"
  | "duplicate_detection"
  | "market_content";

export const FILLER_WORKLOAD_ORDER: readonly FillerWorkloadKind[] = [
  "backfill",
  "deep_analysis",
  "duplicate_detection",
  "market_content",
];

export const DEFAULT_FILLER_ROTATION_WEIGHTS: Readonly<
  Record<FillerWorkloadKind, number>
> = {
  backfill: 4,
  deep_analysis: 2,
  duplicate_detection: 2,
  market_content: 1,
};

/**
 * Builds an evenly interleaved smooth weighted round-robin schedule across
 * enabled filler workloads so stock backfill never starves deep_analysis,
 * duplicate_detection, or market_content.
 */
export function buildWeightedRotationRing(
  weights: Partial<Record<FillerWorkloadKind, number>> = DEFAULT_FILLER_ROTATION_WEIGHTS,
  switches?: Partial<Record<FillerWorkloadKind, boolean>>,
): FillerWorkloadKind[] {
  const entries = FILLER_WORKLOAD_ORDER.filter(
    (kind) => switches?.[kind] !== false,
  ).map((kind) => ({
    kind,
    weight: Math.max(
      1,
      Math.min(
        20,
        Math.floor(weights[kind] ?? DEFAULT_FILLER_ROTATION_WEIGHTS[kind]),
      ),
    ),
    current: 0,
  }));
  if (entries.length === 0) return [];
  const totalWeight = entries.reduce((sum, entry) => sum + entry.weight, 0);
  const ring: FillerWorkloadKind[] = [];
  for (let i = 0; i < totalWeight; i += 1) {
    let best = entries[0]!;
    for (const entry of entries) {
      entry.current += entry.weight;
      if (entry.current > best.current) best = entry;
    }
    best.current -= totalWeight;
    ring.push(best.kind);
  }
  return ring;
}

function parseRotationWeightsEnv(
  raw: string | undefined,
): Record<FillerWorkloadKind, number> {
  const weights: Record<FillerWorkloadKind, number> = {
    ...DEFAULT_FILLER_ROTATION_WEIGHTS,
  };
  if (!raw?.trim()) return weights;
  for (const part of raw.split(/[,|]/)) {
    const [rawKind, rawWeight] = part.split(/[:=]/).map((s) => s.trim());
    if (
      rawKind &&
      (FILLER_WORKLOAD_ORDER as readonly string[]).includes(rawKind)
    ) {
      const parsed = Number(rawWeight);
      if (Number.isFinite(parsed) && parsed >= 1) {
        weights[rawKind as FillerWorkloadKind] = Math.max(
          1,
          Math.min(20, Math.floor(parsed)),
        );
      }
    }
  }
  return weights;
}

export const FILLER_CLASSIFIER_TYPES = {
  backfill: "ai_backfill_enrichment",
  deep_analysis: "ai_deep_analysis",
  duplicate_detection: "ai_duplicate_detection",
} as const;

export const FILLER_FAILURE_CLASSIFIER_TYPES = {
  backfill: "ai_backfill_attempt_failed",
  deep_analysis: "ai_deep_analysis_attempt_failed",
  duplicate_detection: "ai_duplicate_attempt_failed",
} as const;

export const DEFAULT_FILLER_FAILURE_COOLDOWN_MS = 6 * 60 * 60_000;
export const DEFAULT_FILLER_CYCLE_TIME_BUDGET_MS = 180_000;
export const DEFAULT_FILLER_MARKET_RETRY_COOLDOWN_MS = 15 * 60_000;
export const DEFAULT_FILLER_PREFETCH_TTL_MS = 90_000;
export const DEFAULT_FILLER_PEER_STATS_CACHE_TTL_MS = 120_000;
export const DEFAULT_FILLER_SHORT_BATCH_MAX = 20;
export const DEFAULT_FILLER_MEDIUM_BATCH_MAX = 14;
export const DEFAULT_FILLER_LONG_BATCH_MAX = 8;
export const DEFAULT_FILLER_HIGH_RISK_BATCH_MAX = 10;
export const DEFAULT_FILLER_BATCH_OUTPUT_WEIGHT_BUDGET = 12_800;
export const DEFAULT_FILLER_DESC_MAX_CHARS = 600;
export const DEFAULT_FILLER_DUP_MAX_ITEMS_PER_BATCH = 64;
export const DEFAULT_FILLER_TIMEOUT_SHORT_MS = 120_000;
export const DEFAULT_FILLER_TIMEOUT_MEDIUM_MS = 150_000;
export const DEFAULT_FILLER_TIMEOUT_HEAVY_MS = 180_000;
export const DEFAULT_FILLER_TIMEOUT_DUP_MS = 150_000;
export type FillerOutputRichness = "balanced" | "compact";
export const DEFAULT_FILLER_OUTPUT_RICHNESS: FillerOutputRichness = "balanced";
const FILLER_TIMING_WINDOW_MS = 15 * 60_000;
const MAX_FILLER_TIMING_EVENTS = 1_000;
const MAX_PEER_STATS_CACHE_ENTRIES = 500;
const NEW_BATCH_MIN_CYCLE_HEADROOM_MS = 25_000;
const MAX_LAST_ERRORS_PER_CATEGORY = 3;
const ADAPTIVE_BATCH_CLEAN_RECOVERY_STREAK = 2;
const ADAPTIVE_BATCH_STALE_RESET_MS = 30 * 60_000;
const ADAPTIVE_BATCH_HEALTHY_SUCCESS_RATE = 0.95;
const ADAPTIVE_BATCH_HEALTHY_MIN_ATTEMPTS = 5;
const ADAPTIVE_BATCH_HEALTHY_TIMEOUT_WINDOW_MS = 10 * 60_000;
const ADAPTIVE_BATCH_HEALTHY_TIMEOUT_THRESHOLD = 2;
const DEFAULT_ADAPTIVE_HEALTHY_FLOOR = 10;
const DEFAULT_ADAPTIVE_DEGRADED_FLOOR = 4;
const LEGACY_FALLBACK_BATCH_SIZE: Readonly<
  Record<"backfill" | "deep_analysis" | "duplicate_detection", number>
> = {
  backfill: 10,
  deep_analysis: 10,
  duplicate_detection: 12,
};
const FILLER_SETTLED_RATE_WINDOW_MS = 60 * 60_000;

export type FillerSplitCause =
  | "timeout"
  | "truncation"
  | "invalid_json"
  | "schema"
  | "empty"
  | "gateway_deadline"
  | "other";

export function classifySplitCause(detail: {
  code: string;
  reason: string;
}): FillerSplitCause {
  if (/GATEWAY_DEADLINE/i.test(detail.code)) return "gateway_deadline";
  if (/\bTIMEOUT\b/i.test(detail.code)) return "timeout";
  if (
    /\bTRUNCATED_JSON\b/i.test(detail.code) ||
    /(?:TRUNCATED_JSON|TRUNCATED_EMPTY|truncat|finish_reason\s*=\s*length)/i.test(
      detail.reason,
    )
  ) {
    return "truncation";
  }
  if (/\bOUTPUT_SCHEMA_INVALID\b/i.test(detail.code)) return "schema";
  if (/\bEMPTY_RESPONSE\b/i.test(detail.code)) return "empty";
  if (/\b(?:INVALID_JSON|INVALID_PROVIDER_JSON)\b/i.test(detail.code)) {
    return "invalid_json";
  }
  return "other";
}

function classifyAdaptiveShrinkCause(detail: {
  code: string;
  reason: string;
}): "timeout" | "truncation" | null {
  const cause = classifySplitCause(detail);
  if (cause === "timeout") return "timeout";
  if (cause === "gateway_deadline") return null;
  if (
    cause === "truncation" ||
    cause === "invalid_json" ||
    cause === "empty" ||
    cause === "schema"
  ) {
    return "truncation";
  }
  return null;
}

/**
 * R11: Output richness switch (rollbackable via AI_FILLER_OUTPUT_RICHNESS=compact).
 * - "balanced" (default): restores procurement card richness (descriptionZh <= 80,
 *   four procurement comments <= 40, condition/shipping <= 20) while strictly keeping
 *   factual/anti-hallucination and risk-flag guardrails.
 * - "compact" (R10 rollback): descriptionZh <= 60, four comments <= 30, condition/shipping <= 15.
 */
export function buildEnrichmentSystemPrompt(
  richness: FillerOutputRichness = DEFAULT_FILLER_OUTPUT_RICHNESS,
): string {
  const descCap = richness === "compact" ? 60 : 80;
  const metaCap = richness === "compact" ? 15 : 20;
  const commentCap = richness === "compact" ? 30 : 40;
  const styleHint =
    richness === "compact"
      ? "极简输出勿赘述"
      : "精炼充实勿套话（写明具体缺件/配件/瑕疵/版本与价差要点）";
  return `日本特摄中古批量翻译与采购分析引擎。${styleHint}：1) titleZh必填准确中文勿照抄日文(保留DX/CSM/SHF/真骨彫/型号)；descriptionZh提炼缺件/瑕疵/配件/版次与成色要点<=${descCap}字(无描述或无重点填null)；conditionZh/shippingZh<=${metaCap}字(无则null)；2) normalizedTitle与枚举：categoryIp(kamen_rider|ultraman|super_sentai|godzilla|other|unknown)、categoryToyType(figure[SHF/真骨彫/SIC]|dx_belt[ベルト/ドライバー/CSM]|henshin_item|shokugan[装动/掌动/SHODO/CONVERGE]|sofubi|model[Figure-rise]|gashapon|medal|finger_puppet|set|other|unknown)、manufacturer(bandai_spirits|bandai|banpresto|megahouse|plex|other|unknown)、conditionGrade(new_sealed|like_new|used|stained_or_damaged|junk|unknown)、quantityEst；3) 四项采购简评每项<=${commentCap}字勿复述标题价位：sellingPointsZh/jianlouRationaleZh/priceComparisonZh/conditionSummaryZh，严格据peerPriceStatsJpy引用真实日元数字(缺失或count<3写"同类样本不足")。禁编造；deterministicFacts示空箱/缺本体/任选其一/ジャンク时绝不写完整品捡漏。覆盖全itemId，输出紧凑JSON：{"items":[{"itemId":"...","titleZh":"...","descriptionZh":"...|null","conditionZh":"...|null","shippingZh":"...|null","normalizedTitle":"...|null","categoryIp":"...","categoryToyType":"...","manufacturer":"...","conditionGrade":"...","quantityEst":整数或null,"sellingPointsZh":"...","jianlouRationaleZh":"...","priceComparisonZh":"...","conditionSummaryZh":"...","confidence":0到1}]}。`;
}
const FILLER_AI_TASKS = [
  "translation",
  "classification",
  "bulk_filter",
  "cross_validation",
  "market_analysis",
] as const;
const FILLER_AI_TASK_SET = new Set<string>(FILLER_AI_TASKS);

const MARKET_HARD_STOP_CODES = new Set([
  "AI_GATEWAY_NOT_CONFIGURED",
  "AI_GATEWAY_DATA_POLICY_BLOCKED",
  "AI_GATEWAY_ALL_PROVIDERS_COOLDOWN",
  "AI_GATEWAY_CAPACITY_COOLDOWN",
  "AI_ADMISSION_REDIS_UNAVAILABLE",
  "AI_SCOPE_DISABLED",
  "AI_BACKGROUND_QUOTA_DEGRADED",
]);

const DEEP_ANALYSIS_DETAIL_PATHS = new Set([
  "ai.selling_points",
  "ai.jianlou_rationale",
  "ai.price_comparison",
  "ai.condition_summary",
]);

/**
 * Redacts embedded store contact PII (emails, phone numbers, postal addresses,
 * social handles) from untrusted public marketplace listing text BEFORE building
 * AI prompts so a single store footer cannot leak contact info or block a whole
 * public batch at the K02 egress guard. Raw DB fields are never mutated.
 */
export function redactPublicListingText(
  value: string | null | undefined,
): string | null {
  if (typeof value !== "string") return null;
  const redacted = value
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[已脱敏]")
    .replace(
      /(?:\b0[789]0[-\s]?\d{4}[-\s]?\d{4}\b|\b(?:\+81|0)\d{1,4}[-\s]\d{2,4}[-\s]\d{3,4}\b|\b1[3-9]\d[-\s]?\d{4}[-\s]?\d{4}\b)/g,
      "[已脱敏]",
    )
    .replace(
      /(?:〒\s*\d{3}[-－]\d{4}\s*[^\s,，。]{2,}|(?:東京都|大阪府|京都府|北海道|[^\s]{2,3}県)[^\s,，。]{2,12}\d{1,4}[-－丁目番地号]+\d{1,4}|(?:收货地址|发货地址|家庭住址|寄件地址)\s*[:：]\s*\S+)/gu,
      "[已脱敏]",
    )
    .replace(
      /(?:LINE\s*ID\s*[:：=]?\s*[A-Za-z0-9._-]{3,}|WeChat\s*[:：=]?\s*[A-Za-z0-9._-]{4,}|微信(?:号)?\s*[:：]\s*[A-Za-z0-9._-]{4,})/gi,
      "[已脱敏]",
    )
    .trim();
  return redacted || null;
}

const MAX_FILLER_ERROR_REASON_CHARS = 200;

function sanitizeFillerErrorReason(raw: string): string {
  return (
    redactPublicListingText(
      raw
        // eslint-disable-next-line no-control-regex
        .replace(/[\u0000-\u001F\u007F]/g, " ")
        .replace(
          /(?:postgres(?:ql)?|rediss?|mysql|mongodb(?:\+srv)?):\/\/[^\s"'`)\]]+/gi,
          "[DB_URL]",
        )
        .replace(
          /Failing row contains\s*\([^)]*\)/gi,
          "Failing row contains ([REDACTED])",
        )
        .replace(/Bearer\s+[A-Za-z0-9._-]{8,}/gi, "Bearer [REDACTED]")
        .replace(/\b(?:sk|ms)-[A-Za-z0-9_-]{8,}\b/gi, "[REDACTED]")
        .replace(/https?:\/\/[^\s"'`)\]]+/gi, "[URL]")
        .replace(/\s+/g, " ")
        .trim(),
    ) ?? "unknown_error"
  ).slice(0, MAX_FILLER_ERROR_REASON_CHARS);
}

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
  shouldContinue?: () => boolean,
): Promise<void> {
  const limit = Math.max(1, Math.min(items.length, Math.floor(concurrency)));
  if (limit <= 1) {
    for (let i = 0; i < items.length; i += 1) {
      if (shouldContinue && !shouldContinue()) break;
      await worker(items[i]!, i);
    }
    return;
  }
  let cursor = 0;
  let fatalError: unknown;
  let hasFatal = false;
  const runWorker = async () => {
    while (!hasFatal) {
      if (shouldContinue && !shouldContinue()) break;
      const idx = cursor;
      if (idx >= items.length) break;
      cursor += 1;
      try {
        await worker(items[idx]!, idx);
      } catch (error) {
        if (!hasFatal) {
          hasFatal = true;
          fatalError = error;
        }
        break;
      }
    }
  };
  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  if (hasFatal) throw fatalError;
}

export type FillerErrorRecord = {
  code: string;
  at: string;
  reason: string;
};

export type FillerConfig = {
  enabled: boolean;
  switches: Record<FillerWorkloadKind, boolean>;
  backfillBatchSize: number;
  deepAnalysisBatchSize: number;
  duplicateGroupBatchSize: number;
  adaptiveHealthyFloor: number;
  adaptiveDegradedFloor: number;
  marketSegmentsPerCycle: number;
  batchCharBudget: number;
  maxBatchesPerCycle: number;
  batchConcurrency: number;
  cycleTimeBudgetMs: number;
  failureCooldownMs: number;
  marketRetryCooldownMs: number;
  rotationWeights: Record<FillerWorkloadKind, number>;
  // R10/R11 slot utilization, split governance & tok/req tuning (all env-rollbackable)
  prefetchEnabled: boolean;
  prefetchTtlMs: number;
  pipelineMultiKind: boolean;
  peerStatsCacheTtlMs: number;
  sizeBucketingEnabled: boolean;
  shortBatchMax: number;
  mediumBatchMax: number;
  longBatchMax: number;
  highRiskBatchMax: number;
  batchOutputWeightBudget: number;
  descMaxChars: number;
  dupMaxItemsPerBatch: number;
  timeoutShortMs: number;
  timeoutMediumMs: number;
  timeoutHeavyMs: number;
  timeoutDupMs: number;
  outputRichness: FillerOutputRichness;
};

export type EnrichmentSizeBucket = "short" | "medium" | "long" | "ultra_long";

export type SizeBucketedEntry = {
  rawDescLen: number;
  prunedDescLen: number;
  riskTier: "high" | "normal";
  isolatedUltraLong?: boolean;
  serializedChars: number;
};

export function classifyEnrichmentSizeBucket(
  entry: Pick<
    SizeBucketedEntry,
    "rawDescLen" | "prunedDescLen" | "isolatedUltraLong"
  >,
): EnrichmentSizeBucket {
  if (entry.isolatedUltraLong || entry.rawDescLen > 4_500) return "ultra_long";
  if (entry.prunedDescLen > 360 || entry.rawDescLen > 600) return "long";
  if (entry.prunedDescLen > 120 || entry.rawDescLen > 200) return "medium";
  return "short";
}

export function estimateEnrichmentOutputWeight(
  bucket: EnrichmentSizeBucket,
  riskTier: "high" | "normal",
  richness: FillerOutputRichness = DEFAULT_FILLER_OUTPUT_RICHNESS,
): number {
  const base =
    richness === "compact"
      ? bucket === "short"
        ? 520
        : bucket === "medium"
          ? 760
          : bucket === "long"
            ? 1_150
            : 1_550
      : bucket === "short"
        ? 600
        : bucket === "medium"
          ? 860
          : bucket === "long"
            ? 1_450
            : 2_400;
  const riskMultiplier =
    riskTier === "high" ? (richness === "compact" ? 1.25 : 1.35) : 1;
  return Math.ceil(base * riskMultiplier);
}

export function timeoutForEnrichmentBatch(
  sizeBucket: EnrichmentSizeBucket,
  riskTier: "high" | "normal",
  cfg: Pick<
    FillerConfig,
    "timeoutShortMs" | "timeoutMediumMs" | "timeoutHeavyMs"
  >,
): number {
  if (
    sizeBucket === "ultra_long" ||
    sizeBucket === "long" ||
    (sizeBucket === "medium" && riskTier === "high")
  ) {
    return cfg.timeoutHeavyMs;
  }
  if (sizeBucket === "medium" || riskTier === "high") {
    return cfg.timeoutMediumMs;
  }
  return cfg.timeoutShortMs;
}

export function packEntriesByDualBudget<T>(
  entries: readonly T[],
  measure: (entry: T) => { chars: number; weight: number },
  limits: { maxItems: number; maxChars: number; maxWeight: number },
): T[][] {
  const maxItems = Math.max(1, Math.floor(limits.maxItems));
  const maxChars = Math.max(1, Math.floor(limits.maxChars));
  const maxWeight = Math.max(1, Math.floor(limits.maxWeight));
  const batches: T[][] = [];
  let current: T[] = [];
  let currentChars = 0;
  let currentWeight = 0;

  for (const entry of entries) {
    const m = measure(entry);
    const chars = Math.max(1, Math.ceil(m.chars));
    const weight = Math.max(1, Math.ceil(m.weight));
    if (
      current.length > 0 &&
      (current.length >= maxItems ||
        currentChars + chars > maxChars ||
        currentWeight + weight > maxWeight)
    ) {
      batches.push(current);
      current = [];
      currentChars = 0;
      currentWeight = 0;
    }
    current.push(entry);
    currentChars += chars;
    currentWeight += weight;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

export function bucketMaxItemsForEnrichment(params: {
  sizeBucket: EnrichmentSizeBucket;
  riskTier: "high" | "normal";
  effectiveBatchSize: number;
  configuredBatchSize: number;
  adaptiveBucketCap?: number;
  cfg: Pick<
    FillerConfig,
    "shortBatchMax" | "mediumBatchMax" | "longBatchMax" | "highRiskBatchMax"
  >;
}): number {
  const {
    sizeBucket,
    riskTier,
    effectiveBatchSize,
    configuredBatchSize,
    adaptiveBucketCap,
    cfg,
  } = params;
  let resolved: number;
  if (sizeBucket === "ultra_long") {
    resolved = Math.max(
      1,
      Math.min(effectiveBatchSize, riskTier === "high" ? 3 : 4),
    );
  } else if (riskTier === "high") {
    const cap =
      sizeBucket === "long"
        ? Math.min(cfg.longBatchMax, 5)
        : sizeBucket === "medium"
          ? Math.min(cfg.highRiskBatchMax, 8)
          : cfg.highRiskBatchMax;
    resolved = Math.max(1, Math.min(effectiveBatchSize, cap));
  } else if (sizeBucket === "long") {
    resolved = Math.max(1, Math.min(effectiveBatchSize, cfg.longBatchMax));
  } else if (sizeBucket === "medium") {
    resolved = Math.max(1, Math.min(effectiveBatchSize, cfg.mediumBatchMax));
  } else if (
    effectiveBatchSize >= configuredBatchSize &&
    configuredBatchSize >= 14
  ) {
    // Short + normal: allow upsizing up to cfg.shortBatchMax (default 20) ONLY
    // when healthy at full configured batch size (>=14); per-bucket adaptive
    // step-down (adaptiveBucketCap) or global shrink automatically steps down.
    resolved = Math.max(effectiveBatchSize, cfg.shortBatchMax);
  } else {
    resolved = Math.max(1, effectiveBatchSize);
  }
  if (
    typeof adaptiveBucketCap === "number" &&
    Number.isFinite(adaptiveBucketCap)
  ) {
    resolved = Math.max(1, Math.min(resolved, Math.floor(adaptiveBucketCap)));
  }
  return resolved;
}

function envFlag(
  env: Record<string, string | undefined>,
  name: string,
  defaultValue: boolean,
) {
  const raw = env[name]?.trim().toLowerCase();
  if (raw === "false" || raw === "0" || raw === "off") return false;
  if (raw === "true" || raw === "1" || raw === "on") return true;
  return defaultValue;
}

function envPositiveInt(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
  min: number,
  max: number,
) {
  const parsed = Number(env[name]);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(parsed)));
}

export function fillerConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): FillerConfig {
  const master = envFlag(env, "AI_FILLER_ENABLED", true);
  const adaptiveHealthyFloor = envPositiveInt(
    env,
    "AI_FILLER_ADAPTIVE_HEALTHY_FLOOR",
    DEFAULT_ADAPTIVE_HEALTHY_FLOOR,
    2,
    40,
  );
  const adaptiveDegradedFloor = Math.min(
    adaptiveHealthyFloor,
    envPositiveInt(
      env,
      "AI_FILLER_ADAPTIVE_DEGRADED_FLOOR",
      DEFAULT_ADAPTIVE_DEGRADED_FLOOR,
      2,
      40,
    ),
  );
  return {
    enabled: master,
    switches: {
      backfill: master && envFlag(env, "AI_FILLER_BACKFILL_ENABLED", true),
      deep_analysis:
        master && envFlag(env, "AI_FILLER_DEEP_ANALYSIS_ENABLED", true),
      duplicate_detection:
        master && envFlag(env, "AI_FILLER_DUPLICATE_DETECTION_ENABLED", true),
      market_content:
        master && envFlag(env, "AI_FILLER_MARKET_CONTENT_ENABLED", true),
    },
    backfillBatchSize: envPositiveInt(
      env,
      "AI_FILLER_BACKFILL_BATCH_SIZE",
      14,
      1,
      80,
    ),
    deepAnalysisBatchSize: envPositiveInt(
      env,
      "AI_FILLER_DEEP_ANALYSIS_BATCH_SIZE",
      14,
      1,
      80,
    ),
    duplicateGroupBatchSize: envPositiveInt(
      env,
      "AI_FILLER_DUPLICATE_GROUP_BATCH_SIZE",
      16,
      1,
      60,
    ),
    adaptiveHealthyFloor,
    adaptiveDegradedFloor,
    marketSegmentsPerCycle: envPositiveInt(
      env,
      "AI_FILLER_MARKET_SEGMENTS_PER_CYCLE",
      2,
      1,
      16,
    ),
    batchCharBudget: envPositiveInt(
      env,
      "AI_FILLER_BATCH_CHAR_BUDGET",
      120_000,
      8_000,
      165_000,
    ),
    maxBatchesPerCycle: envPositiveInt(
      env,
      "AI_FILLER_MAX_BATCHES_PER_CYCLE",
      6,
      1,
      12,
    ),
    batchConcurrency: envPositiveInt(
      env,
      "AI_FILLER_BATCH_CONCURRENCY",
      3,
      1,
      4,
    ),
    cycleTimeBudgetMs: envPositiveInt(
      env,
      "AI_FILLER_CYCLE_TIME_BUDGET_MS",
      DEFAULT_FILLER_CYCLE_TIME_BUDGET_MS,
      30_000,
      300_000,
    ),
    failureCooldownMs: envPositiveInt(
      env,
      "AI_FILLER_FAILURE_COOLDOWN_MS",
      DEFAULT_FILLER_FAILURE_COOLDOWN_MS,
      60_000,
      24 * 60 * 60_000,
    ),
    marketRetryCooldownMs: envPositiveInt(
      env,
      "AI_FILLER_MARKET_RETRY_COOLDOWN_MS",
      DEFAULT_FILLER_MARKET_RETRY_COOLDOWN_MS,
      30_000,
      60 * 60_000,
    ),
    rotationWeights: parseRotationWeightsEnv(env.AI_FILLER_ROTATION_WEIGHTS),
    prefetchEnabled: envFlag(env, "AI_FILLER_PREFETCH_ENABLED", true),
    prefetchTtlMs: envPositiveInt(
      env,
      "AI_FILLER_PREFETCH_TTL_MS",
      DEFAULT_FILLER_PREFETCH_TTL_MS,
      10_000,
      300_000,
    ),
    pipelineMultiKind: envFlag(env, "AI_FILLER_PIPELINE_MULTI_KIND", true),
    peerStatsCacheTtlMs: envPositiveInt(
      env,
      "AI_FILLER_PEER_STATS_CACHE_TTL_MS",
      DEFAULT_FILLER_PEER_STATS_CACHE_TTL_MS,
      0,
      600_000,
    ),
    sizeBucketingEnabled: envFlag(
      env,
      "AI_FILLER_SIZE_BUCKETING_ENABLED",
      true,
    ),
    shortBatchMax: envPositiveInt(
      env,
      "AI_FILLER_SHORT_BATCH_MAX",
      DEFAULT_FILLER_SHORT_BATCH_MAX,
      1,
      40,
    ),
    mediumBatchMax: envPositiveInt(
      env,
      "AI_FILLER_MEDIUM_BATCH_MAX",
      DEFAULT_FILLER_MEDIUM_BATCH_MAX,
      1,
      40,
    ),
    longBatchMax: envPositiveInt(
      env,
      "AI_FILLER_LONG_BATCH_MAX",
      DEFAULT_FILLER_LONG_BATCH_MAX,
      1,
      30,
    ),
    highRiskBatchMax: envPositiveInt(
      env,
      "AI_FILLER_HIGH_RISK_BATCH_MAX",
      DEFAULT_FILLER_HIGH_RISK_BATCH_MAX,
      1,
      30,
    ),
    batchOutputWeightBudget: envPositiveInt(
      env,
      "AI_FILLER_BATCH_OUTPUT_WEIGHT_BUDGET",
      DEFAULT_FILLER_BATCH_OUTPUT_WEIGHT_BUDGET,
      2_000,
      MEGASEEK_MAX_OUTPUT_TOKENS,
    ),
    descMaxChars: envPositiveInt(
      env,
      "AI_FILLER_DESC_MAX_CHARS",
      DEFAULT_FILLER_DESC_MAX_CHARS,
      200,
      2_000,
    ),
    dupMaxItemsPerBatch: envPositiveInt(
      env,
      "AI_FILLER_DUP_MAX_ITEMS_PER_BATCH",
      DEFAULT_FILLER_DUP_MAX_ITEMS_PER_BATCH,
      4,
      160,
    ),
    timeoutShortMs: envPositiveInt(
      env,
      "AI_FILLER_TIMEOUT_SHORT_MS",
      DEFAULT_FILLER_TIMEOUT_SHORT_MS,
      30_000,
      240_000,
    ),
    timeoutMediumMs: envPositiveInt(
      env,
      "AI_FILLER_TIMEOUT_MEDIUM_MS",
      DEFAULT_FILLER_TIMEOUT_MEDIUM_MS,
      30_000,
      240_000,
    ),
    timeoutHeavyMs: envPositiveInt(
      env,
      "AI_FILLER_TIMEOUT_HEAVY_MS",
      DEFAULT_FILLER_TIMEOUT_HEAVY_MS,
      30_000,
      240_000,
    ),
    timeoutDupMs: envPositiveInt(
      env,
      "AI_FILLER_TIMEOUT_DUP_MS",
      DEFAULT_FILLER_TIMEOUT_DUP_MS,
      30_000,
      240_000,
    ),
    outputRichness:
      env.AI_FILLER_OUTPUT_RICHNESS?.trim().toLowerCase() === "compact"
        ? "compact"
        : DEFAULT_FILLER_OUTPUT_RICHNESS,
  };
}

/**
 * Strictly public market listings only. Never touches private purchase records,
 * ledger bundles, inventory orders, manager notes, or user profiles.
 */
export function publicFillerItemWhere(): Prisma.ItemWhereInput {
  return {
    archivedAt: null,
    deletedAt: null,
    ignored: false,
    purchaseRecord: null,
    status: { in: [ItemStatus.active, ItemStatus.unknown] },
    categoryToyType: { not: ToyType.card },
  };
}

function missingTitleZhWhere(): Prisma.ItemWhereInput {
  return {
    OR: [{ titleZh: null }, { titleZh: "" }],
  };
}

function backfillNeedsWorkWhere(): Prisma.ItemWhereInput {
  return {
    ...publicFillerItemWhere(),
    OR: [
      { titleZh: null },
      { titleZh: "" },
      { translationStatus: { not: "completed" } },
      { categoryIp: CategoryIp.unknown },
      { categoryToyType: ToyType.unknown },
      { manufacturer: Manufacturer.unknown },
      { conditionGrade: ConditionGrade.unknown },
      { confidence: { lt: 0.7 } },
      { needsReview: true },
      { normalizedTitle: null },
    ],
  };
}

export type MarketSegmentSpec = {
  key: string;
  labelZh: string;
  where: Prisma.ItemWhereInput;
};

export type MarketContentKind = "price_guide" | "weekly_report";

/**
 * Mirrors PostgreSQL CHECK constraint `ai_briefs_period_check`:
 *   CHECK ("period" IN ('24h', '7d', '30d', '90d', 'system'))
 * `ai-system.service.ts` writes 24h/7d/30d/90d operational briefs; filler
 * market content briefs use `period = "system"` with deterministic per-target
 * second offsets on `periodStart` so all 16 targets coexist without violating
 * `ai_briefs_period_check`, `ai_briefs_range_check`, or the unique key
 * `(period, period_start)` — even on Mondays when `dayStart === weekStart`.
 */
export const AI_BRIEF_ALLOWED_PERIODS = [
  "24h",
  "7d",
  "30d",
  "90d",
  "system",
] as const;

export const MARKET_BRIEF_DB_PERIOD = "system" as const;
const MARKET_BRIEF_PRICE_GUIDE_SLOT_BASE_SEC = 1;
const MARKET_BRIEF_WEEKLY_REPORT_SLOT_BASE_SEC = 1_001;
const MAX_MARKET_BRIEF_MODEL_LENGTH = 128;
const MAX_JSON_SANITIZE_DEPTH = 16;

export function marketBriefDbPeriodStart(
  kind: MarketContentKind,
  windowStart: Date,
  segmentIndex: number,
): Date {
  const baseMs = Number.isNaN(windowStart.getTime())
    ? utcDayStart(new Date()).getTime()
    : windowStart.getTime();
  const safeIndex = Math.max(
    0,
    Math.min(998, Math.floor(Number.isFinite(segmentIndex) ? segmentIndex : 0)),
  );
  const slotSec =
    (kind === "price_guide"
      ? MARKET_BRIEF_PRICE_GUIDE_SLOT_BASE_SEC
      : MARKET_BRIEF_WEEKLY_REPORT_SLOT_BASE_SEC) + safeIndex;
  return new Date(baseMs + slotSec * 1_000);
}

function stripPostgresUnsafeChars(value: string): string {
  // PostgreSQL JSONB rejects NUL bytes (\u0000) and unpaired UTF-16 surrogates.
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0) continue;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value[i]! + value[i + 1]!;
        i += 1;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    out += value[i]!;
  }
  return out;
}

function clampFiniteNumber(
  value: number,
  min = -Number.MAX_SAFE_INTEGER,
  max = Number.MAX_SAFE_INTEGER,
): number | null {
  if (!Number.isFinite(value)) return null;
  const clamped = Math.max(min, Math.min(max, value));
  return Object.is(clamped, -0) ? 0 : clamped;
}

function clampBoundedInt(
  value: unknown,
  min: number,
  max: number,
  fallback: number,
): number {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function clampConfidenceValue(value: unknown, fallback = 0.5): number {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(0, Math.min(1, num));
}

/**
 * Recursively sanitizes an arbitrary value into a strictly JSON-serializable,
 * PostgreSQL-JSONB-safe Prisma InputJsonValue:
 * - strips `undefined`, `function`, `symbol`, and circular back-references
 * - converts `BigInt` safely (number within safe integer range, else string)
 * - converts `NaN`/`±Infinity` to `null` and clamps extreme finite numbers
 * - strips `\u0000` NUL bytes and unpaired UTF-16 surrogates from strings/keys
 * - converts valid `Date` instances to ISO strings and bounds recursion depth
 */
export function sanitizeJsonValueForPrisma(
  value: unknown,
  depth = 0,
  ancestors: WeakSet<object> = new WeakSet(),
): Prisma.InputJsonValue | null | undefined {
  if (
    value === undefined ||
    typeof value === "function" ||
    typeof value === "symbol"
  ) {
    return undefined;
  }
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return clampFiniteNumber(value);
  if (typeof value === "bigint") {
    if (
      value >= BigInt(Number.MIN_SAFE_INTEGER) &&
      value <= BigInt(Number.MAX_SAFE_INTEGER)
    ) {
      return Number(value);
    }
    return value.toString();
  }
  if (typeof value === "string") return stripPostgresUnsafeChars(value);
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value !== "object") return undefined;
  if (ancestors.has(value)) return undefined;
  if (depth >= MAX_JSON_SANITIZE_DEPTH) {
    return Array.isArray(value) || value instanceof Set ? [] : {};
  }

  ancestors.add(value);
  try {
    if (Array.isArray(value) || value instanceof Set) {
      const source = Array.isArray(value) ? value : [...value.values()];
      const out: Array<Prisma.InputJsonValue | null> = [];
      for (const entry of source) {
        const sanitized = sanitizeJsonValueForPrisma(entry, depth + 1, ancestors);
        if (sanitized !== undefined) out.push(sanitized);
      }
      return out as Prisma.InputJsonArray;
    }

    const entries =
      value instanceof Map
        ? [...value.entries()].map(([k, v]) => [String(k), v] as const)
        : Object.entries(value as Record<string, unknown>);
    const out: Record<string, Prisma.InputJsonValue | null> = {};
    for (const [rawKey, rawVal] of entries) {
      const key = stripPostgresUnsafeChars(rawKey);
      if (!key) continue;
      const sanitized = sanitizeJsonValueForPrisma(rawVal, depth + 1, ancestors);
      if (sanitized !== undefined) out[key] = sanitized;
    }
    return out as Prisma.InputJsonObject;
  } finally {
    ancestors.delete(value);
  }
}

export function sanitizeMarketBriefModel(model: unknown): string {
  if (typeof model !== "string") return "unknown";
  const cleaned = stripPostgresUnsafeChars(model)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_MARKET_BRIEF_MODEL_LENGTH);
  return cleaned || "unknown";
}

function sanitizePriceStatsForPrisma(
  stats: PeerPriceSummary | null | undefined,
): PeerPriceSummary | null {
  if (!stats || typeof stats !== "object") return null;
  const count = clampBoundedInt(stats.count, 0, 1_000_000, 0);
  if (count <= 0) return null;
  return {
    count,
    minJpy: clampBoundedInt(stats.minJpy, 0, Number.MAX_SAFE_INTEGER, 0),
    p25Jpy: clampBoundedInt(stats.p25Jpy, 0, Number.MAX_SAFE_INTEGER, 0),
    medianJpy: clampBoundedInt(stats.medianJpy, 0, Number.MAX_SAFE_INTEGER, 0),
    p75Jpy: clampBoundedInt(stats.p75Jpy, 0, Number.MAX_SAFE_INTEGER, 0),
    maxJpy: clampBoundedInt(stats.maxJpy, 0, Number.MAX_SAFE_INTEGER, 0),
    avgJpy: clampBoundedInt(stats.avgJpy, 0, Number.MAX_SAFE_INTEGER, 0),
  };
}

export function sanitizeMarketBriefResult(
  rawData: Record<string, unknown> | null | undefined,
  meta: {
    kind: MarketContentKind;
    targetKey: string;
    segmentKey: string;
    periodStart: Date;
    periodEnd: Date;
    sampleCount: number;
    overallPriceStatsJpy: PeerPriceSummary | null;
  },
): Prisma.InputJsonObject {
  const sanitizedBase =
    rawData && typeof rawData === "object" && !Array.isArray(rawData)
      ? sanitizeJsonValueForPrisma(rawData)
      : {};
  const baseObj =
    sanitizedBase &&
    typeof sanitizedBase === "object" &&
    !Array.isArray(sanitizedBase)
      ? (sanitizedBase as Record<string, Prisma.InputJsonValue | null>)
      : {};

  const rawSegmentKey = baseObj.segmentKey;
  const resolvedSegmentKey =
    typeof rawSegmentKey === "string" &&
    rawSegmentKey.trim() &&
    rawSegmentKey !== "unknown"
      ? rawSegmentKey.trim().slice(0, 120)
      : meta.segmentKey;

  const combined: Record<string, unknown> = {
    ...baseObj,
    kind: meta.kind,
    targetKey: meta.targetKey,
    segmentKey: resolvedSegmentKey,
    periodStart: meta.periodStart.toISOString(),
    periodEnd: meta.periodEnd.toISOString(),
    published: false,
    generatedBy: "ai_filler",
    sampleCount: clampBoundedInt(meta.sampleCount, 0, 1_000_000, 0),
    overallPriceStatsJpy: sanitizePriceStatsForPrisma(
      meta.overallPriceStatsJpy,
    ),
    confidence: clampConfidenceValue(baseObj.confidence, 0.5),
  };

  const finalSanitized = sanitizeJsonValueForPrisma(combined);
  if (
    finalSanitized &&
    typeof finalSanitized === "object" &&
    !Array.isArray(finalSanitized)
  ) {
    return finalSanitized as Prisma.InputJsonObject;
  }
  return {
    kind: meta.kind,
    targetKey: meta.targetKey,
    segmentKey: meta.segmentKey,
    published: false,
    generatedBy: "ai_filler",
    sampleCount: 0,
    confidence: 0.5,
  };
}

export function buildMarketBriefUpsertArgs(params: {
  kind: MarketContentKind;
  targetKey: string;
  segmentKey: string;
  dbPeriod?: typeof MARKET_BRIEF_DB_PERIOD;
  dbPeriodStart: Date;
  logicalPeriodStart: Date;
  periodEnd: Date;
  model: unknown;
  data: Record<string, unknown> | null | undefined;
  sampleCount: number;
  overallPriceStatsJpy: PeerPriceSummary | null;
}) {
  const period =
    params.dbPeriod &&
    (AI_BRIEF_ALLOWED_PERIODS as readonly string[]).includes(params.dbPeriod)
      ? params.dbPeriod
      : MARKET_BRIEF_DB_PERIOD;
  const periodStart = Number.isNaN(params.dbPeriodStart.getTime())
    ? new Date(utcDayStart(new Date()).getTime() + 1_000)
    : new Date(params.dbPeriodStart.getTime());
  const rawPeriodEnd = Number.isNaN(params.periodEnd.getTime())
    ? new Date(periodStart.getTime() + 86_400_000)
    : new Date(params.periodEnd.getTime());
  const periodEnd =
    rawPeriodEnd.getTime() > periodStart.getTime()
      ? rawPeriodEnd
      : new Date(periodStart.getTime() + 1_000);
  const logicalPeriodStart = Number.isNaN(params.logicalPeriodStart.getTime())
    ? periodStart
    : params.logicalPeriodStart;
  const model = sanitizeMarketBriefModel(params.model);
  const result = sanitizeMarketBriefResult(params.data, {
    kind: params.kind,
    targetKey: params.targetKey,
    segmentKey: params.segmentKey,
    periodStart: logicalPeriodStart,
    periodEnd,
    sampleCount: params.sampleCount,
    overallPriceStatsJpy: params.overallPriceStatsJpy,
  });

  return {
    where: {
      period_periodStart: {
        period,
        periodStart,
      },
    },
    update: {
      periodEnd,
      model,
      result,
    },
    create: {
      period,
      periodStart,
      periodEnd,
      model,
      result,
    },
  };
}

export const MARKET_CONTENT_SEGMENTS: readonly MarketSegmentSpec[] = [
  {
    key: "kamen_rider",
    labelZh: "假面骑士全品类",
    where: { categoryIp: CategoryIp.kamen_rider },
  },
  {
    key: "ultraman",
    labelZh: "奥特曼全品类",
    where: { categoryIp: CategoryIp.ultraman },
  },
  {
    key: "super_sentai",
    labelZh: "超级战队全品类",
    where: { categoryIp: CategoryIp.super_sentai },
  },
  {
    key: "godzilla",
    labelZh: "哥斯拉全品类",
    where: { categoryIp: CategoryIp.godzilla },
  },
  {
    key: "shf",
    labelZh: "S.H.Figuarts / 真骨彫系列",
    where: { collectibleSeries: "shf" },
  },
  {
    key: "dx_belt",
    labelZh: "DX 变身腰带",
    where: { categoryToyType: ToyType.dx_belt },
  },
  {
    key: "sofubi",
    labelZh: "特摄软胶 Sofubi",
    where: { categoryToyType: ToyType.sofubi },
  },
  {
    key: "gashapon",
    labelZh: "特摄扭蛋与食玩",
    where: { categoryToyType: { in: [ToyType.gashapon, ToyType.shokugan] } },
  },
];

type PublicFillerItemRow = {
  id: string;
  productId?: string | null;
  titleRaw: string;
  descriptionRaw: string | null;
  conditionRaw: string | null;
  priceCurrent: number;
  shippingFee: number | null;
  priceTotalEst: number;
  quantityEst: number | null;
  listingType: string;
  categoryIp: CategoryIp;
  categoryToyType: ToyType;
  manufacturer: Manufacturer;
  conditionGrade: ConditionGrade;
  confidence: number;
  needsReview: boolean;
  normalizedTitle: string | null;
  titleZh: string | null;
  descriptionZh: string | null;
  conditionZh: string | null;
  shippingZh: string | null;
  translationStatus: string;
  detailsZh: Prisma.JsonValue | null;
  extractionEvidence: Prisma.JsonValue | null;
  source: { key: string; displayName: string };
};

type BatchEnrichmentEntry = {
  itemId: string;
  titleZh: string;
  descriptionZh: string | null;
  conditionZh: string | null;
  shippingZh: string | null;
  normalizedTitle: string | null;
  categoryIp: CategoryIp;
  categoryToyType: ToyType;
  manufacturer: Manufacturer;
  conditionGrade: ConditionGrade;
  quantityEst: number | null;
  sellingPointsZh: string | null;
  jianlouRationaleZh: string | null;
  priceComparisonZh: string | null;
  conditionSummaryZh: string | null;
  confidence: number;
};

export type PeerBucketScope =
  | "same_product"
  | "same_model_series"
  | "same_series_line"
  | "category_fallback";

export type PeerPriceSummary = {
  count: number;
  minJpy: number;
  p25Jpy: number;
  medianJpy: number;
  p75Jpy: number;
  maxJpy: number;
  avgJpy: number;
  bucketScope?: PeerBucketScope;
  bucketKey?: string;
};

export type PeerPriceCandidateRow = {
  id?: string;
  productId?: string | null;
  titleRaw?: string | null;
  normalizedTitle?: string | null;
  conditionGrade?: ConditionGrade | string | null;
  categoryToyType?: ToyType | string | null;
  priceCurrent: number;
};

const PEER_EXCLUDED_OUTLIER_TITLE_RE =
  /(?:箱のみ|空箱|外箱のみ|本体なし|本体無し|パーツのみ|部品のみ|説明書のみ|取説のみ|ジャンク|junk|まとめ売り|大量セット)/i;

function detectPeerProductLine(title: string | null | undefined): string {
  if (!title) return "unknown";
  if (/真骨彫|真骨雕/i.test(title)) return "shf_shinkocchou";
  if (/s\.?\s*h\.?\s*figuarts|フィギュアーツ|\bshf\b/i.test(title))
    return "shf_standard";
  if (/s\.?\s*h\.?\s*monsterarts/i.test(title)) return "shma";
  if (/\bs\.?\s*i\.?\s*c\.?\b/i.test(title)) return "sic";
  if (/\bcsm\b|コンプリートセレクション|コンセレ/i.test(title)) return "csm";
  if (/メモリアル|memorial/i.test(title)) return "memorial";
  if (/装動|掌動|超動|shodo|so[\s\-‐]*do/i.test(title)) return "shodo";
  if (/コンバージ|converge/i.test(title)) return "converge";
  if (/figure[\s\-‐]*rise|フィギュアライズ/i.test(title)) return "figure_rise";
  if (/\bdx\b/i.test(title)) return "dx";
  return "standard";
}

function isPeerOutlierListing(row: PeerPriceCandidateRow): boolean {
  if (row.conditionGrade === ConditionGrade.junk) return true;
  if (row.titleRaw && PEER_EXCLUDED_OUTLIER_TITLE_RE.test(row.titleRaw)) {
    return true;
  }
  return false;
}

/**
 * R6: Selects narrow comparable peer prices in priority order:
 *   1. same_product (matching productId, >= 3 peers)
 *   2. same_model_series (matching productLine + titleSimilarity >= 0.35, >= 3 peers)
 *   3. same_series_line (matching productLine inside category bucket, >= 3 peers)
 *   4. category_fallback (category bucket with junk/empty-box outliers filtered when target is intact)
 */
export function selectNarrowPeerPrices(
  target: Pick<
    PublicFillerItemRow,
    "id" | "productId" | "titleRaw" | "normalizedTitle" | "conditionGrade" | "categoryIp" | "categoryToyType"
  >,
  peers: readonly PeerPriceCandidateRow[],
): PeerPriceSummary | null {
  const withoutSelf = peers.filter(
    (peer) =>
      Number.isFinite(peer.priceCurrent) &&
      peer.priceCurrent > 0 &&
      (!peer.id || peer.id !== target.id),
  );
  if (withoutSelf.length === 0) return null;

  const targetIsOutlier = isPeerOutlierListing({
    titleRaw: target.titleRaw,
    conditionGrade: target.conditionGrade,
    priceCurrent: 1,
  });
  const comparablePool = targetIsOutlier
    ? withoutSelf
    : withoutSelf.filter((peer) => !isPeerOutlierListing(peer));
  const pool = comparablePool.length >= 3 ? comparablePool : withoutSelf;

  // 1. Same canonical productId
  if (target.productId) {
    const sameProduct = pool.filter((peer) => peer.productId === target.productId);
    if (sameProduct.length >= 3) {
      const summary = summarizePrices(sameProduct.map((p) => p.priceCurrent));
      if (summary) {
        return {
          ...summary,
          bucketScope: "same_product",
          bucketKey: `product:${target.productId}`,
        };
      }
    }
  }

  const targetTitle = target.normalizedTitle || target.titleRaw;
  const targetLine = detectPeerProductLine(targetTitle);

  // 2. Same productLine + model/series title similarity
  const sameModel = pool.filter((peer) => {
    const peerTitle = peer.normalizedTitle || peer.titleRaw;
    if (!peerTitle) return false;
    const peerLine = detectPeerProductLine(peerTitle);
    if (targetLine !== "standard" && targetLine !== "unknown" && peerLine !== targetLine) {
      return false;
    }
    return titleSimilarity(targetTitle, peerTitle) >= 0.35;
  });
  if (sameModel.length >= 3) {
    const summary = summarizePrices(sameModel.map((p) => p.priceCurrent));
    if (summary) {
      return {
        ...summary,
        bucketScope: "same_model_series",
        bucketKey: `${target.categoryIp}:${target.categoryToyType}:${targetLine}:model`,
      };
    }
  }

  // 3. Same edition/series line inside category bucket (prevents CSM vs DX or SHF 真骨彫 vs regular mixing)
  if (targetLine !== "standard" && targetLine !== "unknown") {
    const sameLine = pool.filter((peer) => {
      const peerTitle = peer.normalizedTitle || peer.titleRaw;
      return Boolean(peerTitle) && detectPeerProductLine(peerTitle) === targetLine;
    });
    if (sameLine.length >= 3) {
      const summary = summarizePrices(sameLine.map((p) => p.priceCurrent));
      if (summary) {
        return {
          ...summary,
          bucketScope: "same_series_line",
          bucketKey: `${target.categoryIp}:${target.categoryToyType}:${targetLine}`,
        };
      }
    }
  }

  // 4. Filtered category fallback
  const fallbackSummary = summarizePrices(pool.map((p) => p.priceCurrent));
  if (!fallbackSummary) return null;
  return {
    ...fallbackSummary,
    bucketScope: "category_fallback",
    bucketKey: `${target.categoryIp}:${target.categoryToyType}`,
  };
}

export function summarizePrices(prices: readonly number[]): PeerPriceSummary | null {
  const valid = prices
    .filter((value) => Number.isFinite(value) && value > 0)
    .sort((left, right) => left - right);
  if (valid.length === 0) return null;
  const percentile = (ratio: number) => {
    const index = Math.min(
      valid.length - 1,
      Math.max(0, Math.floor((valid.length - 1) * ratio)),
    );
    return valid[index]!;
  };
  const sum = valid.reduce((total, value) => total + value, 0);
  return {
    count: valid.length,
    minJpy: valid[0]!,
    p25Jpy: percentile(0.25),
    medianJpy: percentile(0.5),
    p75Jpy: percentile(0.75),
    maxJpy: valid[valid.length - 1]!,
    avgJpy: Math.round(sum / valid.length),
  };
}

export function normalizeTitleForSimilarity(value: string) {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(
      /(?:中古|美品|未開封|新品|即決|送料無料|送料込み|匿名配送|現状品|ジャンク|まとめ売り|セット|大量)/gu,
      " ",
    )
    .replace(/[\p{P}\p{S}\s]+/gu, " ")
    .trim();
}

function charTrigrams(value: string) {
  const compact = value.replace(/\s+/g, "");
  if (!compact) return new Set<string>();
  if (compact.length < 3) return new Set([compact]);
  const grams = new Set<string>();
  for (let index = 0; index <= compact.length - 3; index += 1) {
    grams.add(compact.slice(index, index + 3));
  }
  return grams;
}

export function titleSimilarity(left: string, right: string) {
  const a = normalizeTitleForSimilarity(left);
  const b = normalizeTitleForSimilarity(right);
  if (!a || !b) return 0;
  if (a === b) return 1;
  const gramsA = charTrigrams(a);
  const gramsB = charTrigrams(b);
  if (gramsA.size === 0 || gramsB.size === 0) return 0;
  let intersection = 0;
  for (const gram of gramsA) if (gramsB.has(gram)) intersection += 1;
  return intersection / Math.sqrt(gramsA.size * gramsB.size);
}

export type DuplicateCandidateItem = {
  id: string;
  titleRaw: string;
  titleZh: string | null;
  normalizedTitle: string | null;
  descriptionRaw: string | null;
  priceCurrent: number;
  shippingFee: number | null;
  conditionGrade: ConditionGrade;
  categoryIp: CategoryIp;
  categoryToyType: ToyType;
  source: { key: string; displayName: string };
};

export type DuplicateCandidateGroup = {
  groupId: string;
  items: DuplicateCandidateItem[];
  maxSimilarity: number;
};

/**
 * Deterministic pre-clustering of public items with similar titles so MegaSeek
 * only evaluates plausible same-product groups (2..8 items per cluster).
 */
export function buildSimilarTitleGroups(
  items: readonly DuplicateCandidateItem[],
  options: { threshold?: number; maxGroupSize?: number } = {},
): {
  groups: DuplicateCandidateGroup[];
  singletons: DuplicateCandidateItem[];
} {
  const threshold = options.threshold ?? 0.45;
  const maxGroupSize = Math.max(2, options.maxGroupSize ?? 8);
  const visited = new Set<string>();
  const groups: DuplicateCandidateGroup[] = [];
  const singletons: DuplicateCandidateItem[] = [];

  for (let i = 0; i < items.length; i += 1) {
    const seed = items[i]!;
    if (visited.has(seed.id)) continue;
    const cluster: DuplicateCandidateItem[] = [seed];
    let maxSim = 0;
    for (let j = i + 1; j < items.length && cluster.length < maxGroupSize; j += 1) {
      const candidate = items[j]!;
      if (visited.has(candidate.id)) continue;
      if (
        seed.categoryIp !== CategoryIp.unknown &&
        candidate.categoryIp !== CategoryIp.unknown &&
        seed.categoryIp !== candidate.categoryIp
      )
        continue;
      const similarity = titleSimilarity(
        seed.normalizedTitle || seed.titleRaw,
        candidate.normalizedTitle || candidate.titleRaw,
      );
      if (similarity >= threshold) {
        cluster.push(candidate);
        maxSim = Math.max(maxSim, similarity);
      }
    }
    if (cluster.length >= 2) {
      for (const member of cluster) visited.add(member.id);
      groups.push({
        groupId: `dup-${groups.length + 1}-${seed.id.slice(0, 8)}`,
        items: cluster,
        maxSimilarity: Number(maxSim.toFixed(3)),
      });
    } else {
      visited.add(seed.id);
      singletons.push(seed);
    }
  }
  return { groups, singletons };
}

export function mergeDeepAnalysisDetailsZh(
  existing: Prisma.JsonValue | null | undefined,
  entry: Pick<
    BatchEnrichmentEntry,
    | "sellingPointsZh"
    | "jianlouRationaleZh"
    | "priceComparisonZh"
    | "conditionSummaryZh"
  >,
): Array<{ path: string; labelZh?: string; valueZh: string }> {
  const preserved: Array<{ path: string; labelZh?: string; valueZh: string }> =
    [];
  for (const row of Array.isArray(existing) ? existing : []) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const record = row as Record<string, unknown>;
    if (
      typeof record.path === "string" &&
      !DEEP_ANALYSIS_DETAIL_PATHS.has(record.path) &&
      typeof record.valueZh === "string"
    ) {
      preserved.push({
        path: record.path,
        ...(typeof record.labelZh === "string"
          ? { labelZh: record.labelZh }
          : {}),
        valueZh: record.valueZh,
      });
    }
  }
  const deepRows: Array<{ path: string; labelZh?: string; valueZh: string }> =
    [];
  if (entry.sellingPointsZh) {
    deepRows.push({
      path: "ai.selling_points",
      labelZh: "核心卖点",
      valueZh: entry.sellingPointsZh,
    });
  }
  if (entry.jianlouRationaleZh) {
    deepRows.push({
      path: "ai.jianlou_rationale",
      labelZh: "捡漏理由",
      valueZh: entry.jianlouRationaleZh,
    });
  }
  if (entry.priceComparisonZh) {
    deepRows.push({
      path: "ai.price_comparison",
      labelZh: "同类比价",
      valueZh: entry.priceComparisonZh,
    });
  }
  if (entry.conditionSummaryZh) {
    deepRows.push({
      path: "ai.condition_summary",
      labelZh: "成色简评",
      valueZh: entry.conditionSummaryZh,
    });
  }
  return [...deepRows, ...preserved];
}

function mergeJsonObject(
  existing: Prisma.JsonValue | null | undefined,
  patch: Record<string, unknown>,
): Prisma.InputJsonValue {
  const base =
    existing && typeof existing === "object" && !Array.isArray(existing)
      ? (existing as Record<string, unknown>)
      : {};
  return { ...base, ...patch } as Prisma.InputJsonValue;
}

export function utcDayStart(now = new Date()) {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
  );
}

export function utcWeekStart(now = new Date()) {
  const day = now.getUTCDay(); // 0=Sun..6=Sat
  const offsetToMonday = day === 0 ? -6 : 1 - day;
  return new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate() + offsetToMonday,
    ),
  );
}

export type FillerRunResult = {
  kind: FillerWorkloadKind | "auto";
  executedKind?: FillerWorkloadKind;
  skipped?: string;
  stopped?: boolean;
  quotaState: GatewayQuotaState;
  quotaResetAt?: string;
  processed: number;
  failed: number;
  splits: number;
  requests: number;
  interrupted: boolean;
  details?: Record<string, unknown>;
};

export type FillerCategoryRunStats = {
  processed: number;
  failed: number;
  splits: number;
  requests: number;
  successRate: number | null;
};

type FillerCategoryRunCounters = {
  processed: number;
  failed: number;
  splits: number;
  requests: number;
};

function createEmptyRunCounters(): Record<
  FillerWorkloadKind,
  FillerCategoryRunCounters
> {
  return {
    backfill: { processed: 0, failed: 0, splits: 0, requests: 0 },
    deep_analysis: { processed: 0, failed: 0, splits: 0, requests: 0 },
    duplicate_detection: { processed: 0, failed: 0, splits: 0, requests: 0 },
    market_content: { processed: 0, failed: 0, splits: 0, requests: 0 },
  };
}

function toCategoryRunStats(
  counters: FillerCategoryRunCounters,
): FillerCategoryRunStats {
  const attempts = counters.processed + counters.failed;
  return {
    processed: counters.processed,
    failed: counters.failed,
    splits: counters.splits,
    requests: counters.requests,
    successRate:
      attempts > 0 ? Number((counters.processed / attempts).toFixed(4)) : null,
  };
}

@Injectable()
export class AiFillerService {
  private readonly logger = new Logger(AiFillerService.name);
  private autoRotationCursor = 0;
  private readonly lastRunAtByKind: Partial<Record<FillerWorkloadKind, number>> =
    {};
  private statsUtcDay = "";
  private todayRunCounters: Record<
    FillerWorkloadKind,
    FillerCategoryRunCounters
  > = createEmptyRunCounters();
  private lastCycleAt: string | null = null;
  private lastBatchAt: string | null = null;
  private readonly lastErrorsByCategory: Record<
    FillerWorkloadKind,
    FillerErrorRecord[]
  > = {
    backfill: [],
    deep_analysis: [],
    duplicate_detection: [],
    market_content: [],
  };
  private readonly failedMarketTargetCooldowns = new Map<
    string,
    { until: number; failures: number }
  >();
  private readonly adaptiveBatchState: Partial<
    Record<
      "backfill" | "deep_analysis" | "duplicate_detection",
      {
        limit: number;
        cleanStreak: number;
        shrunkAtMs: number;
        recentTimeoutCount: number;
        lastTimeoutAtMs: number;
      }
    >
  > = {};

  // R10: In-flight item reservation across concurrent cycles (zero duplicate scanning/billing)
  private readonly inFlightItemIdsByKind: Record<
    "backfill" | "deep_analysis" | "duplicate_detection",
    Set<string>
  > = {
    backfill: new Set(),
    deep_analysis: new Set(),
    duplicate_detection: new Set(),
  };

  // R10: Process-wide dispatch semaphore aligned with effectiveBgConcurrency so 3 concurrent
  // worker cycles do not pile up 9 simultaneous requests onto 3 admission slots.
  private activeDispatchCount = 0;
  private readonly dispatchWaiters: Array<() => void> = [];

  // R10: Background candidate prefetch cache (overlaps DB fetch with MegaSeek HTTP wait)
  private readonly prefetchedByKind: Partial<
    Record<
      "backfill" | "deep_analysis",
      {
        fetchedAtMs: number;
        rows: PublicFillerItemRow[];
        peerStats: Map<string, PeerPriceSummary | null>;
      }
    >
  > = {};
  private readonly prefetchInFlight = new Set<"backfill" | "deep_analysis">();

  // R10: Short-TTL peer-price bucket cache (avoids 10-40 repeated DB queries every cycle)
  private readonly peerBucketCache = new Map<
    string,
    { expiresAtMs: number; rows: PeerPriceCandidateRow[] }
  >();

  // R10: Market content all-done short-circuit for current UTC day+week (0ms when 16/16 done)
  private marketAllDoneKey: string | null = null;

  // R11: Per-bucket adaptive batch cap so heavy/long/high-risk or upsized short(20)/medium(14)
  // batches step down and recover independently without poisoning healthy sibling buckets.
  private readonly adaptiveBucketState = new Map<
    string,
    {
      limit: number;
      cleanStreak: number;
      shrunkAtMs: number;
      recentTimeoutCount: number;
      lastTimeoutAtMs: number;
    }
  >();

  // R10/R11: Rolling 15-minute cycle & batch phase timing + split-source observability
  private readonly timingEvents: Array<{
    atMs: number;
    kind: FillerWorkloadKind;
    candidateFetchMs: number;
    llmBatchMs: number;
    persistMs: number;
    batchGapMs: number | null;
    splits: number;
    requests: number;
    prefetchHit: boolean;
    sizeBucket?: EnrichmentSizeBucket;
    riskTier?: "high" | "normal";
    batchItems?: number;
    batchMembers?: number;
    splitCauses?: FillerSplitCause[];
    isBatchCompletion?: boolean;
  }> = [];
  private lastBatchCompletedAtMs = 0;
  private totalDuplicateSkips = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: AiGatewayService,
    private readonly productAi: ProductAiService,
  ) {}

  private acquireFillerDispatchSlot(
    maxConcurrent: number,
    shouldContinue?: () => boolean,
  ): Promise<(() => void) | null> {
    const cap = Math.max(1, Math.floor(maxConcurrent));
    if (shouldContinue && !shouldContinue()) return Promise.resolve(null);
    if (this.activeDispatchCount < cap) {
      this.activeDispatchCount += 1;
      return Promise.resolve(this.createDispatchRelease());
    }
    return new Promise<(() => void) | null>((resolve) => {
      const tryWake = () => {
        if (shouldContinue && !shouldContinue()) {
          resolve(null);
          return;
        }
        if (this.activeDispatchCount < cap) {
          this.activeDispatchCount += 1;
          resolve(this.createDispatchRelease());
          return;
        }
        this.dispatchWaiters.push(tryWake);
      };
      this.dispatchWaiters.push(tryWake);
    });
  }

  private createDispatchRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeDispatchCount = Math.max(0, this.activeDispatchCount - 1);
      const next = this.dispatchWaiters.shift();
      if (next) next();
    };
  }

  private reserveInFlightItems(
    kind: "backfill" | "deep_analysis" | "duplicate_detection",
    ids: readonly string[],
  ): string[] {
    const set = this.inFlightItemIdsByKind[kind];
    const reserved: string[] = [];
    for (const id of ids) {
      if (set.has(id)) {
        this.totalDuplicateSkips += 1;
        continue;
      }
      set.add(id);
      reserved.push(id);
    }
    return reserved;
  }

  private releaseInFlightItems(
    kind: "backfill" | "deep_analysis" | "duplicate_detection",
    ids: readonly string[],
  ): void {
    const set = this.inFlightItemIdsByKind[kind];
    for (const id of ids) set.delete(id);
  }

  private adaptiveBucketKey(
    mode: "backfill" | "deep_analysis",
    sizeBucket: EnrichmentSizeBucket,
    riskTier: "high" | "normal",
  ): string {
    return `${mode}:${sizeBucket}:${riskTier}`;
  }

  private effectiveBucketCapFor(
    mode: "backfill" | "deep_analysis",
    sizeBucket: EnrichmentSizeBucket,
    riskTier: "high" | "normal",
    nowMs: number,
  ): number | undefined {
    const key = this.adaptiveBucketKey(mode, sizeBucket, riskTier);
    const state = this.adaptiveBucketState.get(key);
    if (!state) return undefined;
    if (nowMs - state.shrunkAtMs >= ADAPTIVE_BATCH_STALE_RESET_MS) {
      this.adaptiveBucketState.delete(key);
      return undefined;
    }
    return state.limit;
  }

  private recordBucketTimeoutShrink(
    mode: "backfill" | "deep_analysis",
    sizeBucket: EnrichmentSizeBucket,
    riskTier: "high" | "normal",
    timedOutSliceSize: number,
    baseCap: number,
    cfg: Pick<FillerConfig, "adaptiveHealthyFloor" | "adaptiveDegradedFloor">,
    nowMs: number,
    cause: "timeout" | "truncation",
  ): void {
    const key = this.adaptiveBucketKey(mode, sizeBucket, riskTier);
    const health = this.isAdaptiveHealthy(mode);
    const existing = this.adaptiveBucketState.get(key);
    const withinWindow =
      existing != null &&
      existing.lastTimeoutAtMs > 0 &&
      nowMs - existing.lastTimeoutAtMs <=
        ADAPTIVE_BATCH_HEALTHY_TIMEOUT_WINDOW_MS;
    const recentTimeoutCount = withinWindow
      ? existing.recentTimeoutCount + 1
      : 1;
    const currentLimit = existing?.limit ?? baseCap;

    if (
      health.provenHealthy &&
      cause === "timeout" &&
      recentTimeoutCount < ADAPTIVE_BATCH_HEALTHY_TIMEOUT_THRESHOLD
    ) {
      this.adaptiveBucketState.set(key, {
        limit: currentLimit,
        cleanStreak: 0,
        shrunkAtMs: existing?.shrunkAtMs ?? nowMs,
        recentTimeoutCount,
        lastTimeoutAtMs: nowMs,
      });
      return;
    }

    const healthyBucketFloor =
      sizeBucket === "ultra_long"
        ? 2
        : riskTier === "high"
          ? Math.min(baseCap, sizeBucket === "long" ? 3 : 4)
          : sizeBucket === "long"
            ? Math.min(baseCap, 5)
            : sizeBucket === "medium"
              ? Math.min(baseCap, cfg.adaptiveHealthyFloor)
              : Math.min(baseCap, Math.max(cfg.adaptiveHealthyFloor, 12));
    const floor = health.degraded
      ? Math.min(healthyBucketFloor, cfg.adaptiveDegradedFloor)
      : healthyBucketFloor;
    const step = currentLimit <= 6 ? 1 : 2;
    const nextLimit = Math.max(
      floor,
      Math.min(baseCap, Math.min(currentLimit, timedOutSliceSize) - step),
    );
    this.adaptiveBucketState.set(key, {
      limit: nextLimit,
      cleanStreak: 0,
      shrunkAtMs: nowMs,
      recentTimeoutCount: 0,
      lastTimeoutAtMs: nowMs,
    });
  }

  private recordCleanBucketSuccess(
    mode: "backfill" | "deep_analysis",
    sizeBucket: EnrichmentSizeBucket,
    riskTier: "high" | "normal",
    baseCap: number,
    nowMs: number,
  ): void {
    const key = this.adaptiveBucketKey(mode, sizeBucket, riskTier);
    const state = this.adaptiveBucketState.get(key);
    if (!state) return;
    state.cleanStreak += 1;
    if (state.cleanStreak >= ADAPTIVE_BATCH_CLEAN_RECOVERY_STREAK) {
      const step = state.limit < 6 ? 1 : 2;
      const nextLimit = Math.min(baseCap, state.limit + step);
      if (nextLimit >= baseCap) {
        this.adaptiveBucketState.delete(key);
      } else {
        this.adaptiveBucketState.set(key, {
          limit: nextLimit,
          cleanStreak: 0,
          shrunkAtMs: nowMs,
          recentTimeoutCount: 0,
          lastTimeoutAtMs: 0,
        });
      }
    }
  }

  private adaptiveBucketCapsSnapshot(cfg: FillerConfig, nowMs: number) {
    const buildFor = (mode: "backfill" | "deep_analysis") => {
      const configured =
        mode === "backfill"
          ? cfg.backfillBatchSize
          : cfg.deepAnalysisBatchSize;
      const effective = this.effectiveBatchSizeFor(mode, configured, nowMs);
      return {
        short: bucketMaxItemsForEnrichment({
          sizeBucket: "short",
          riskTier: "normal",
          effectiveBatchSize: effective,
          configuredBatchSize: configured,
          adaptiveBucketCap: this.effectiveBucketCapFor(
            mode,
            "short",
            "normal",
            nowMs,
          ),
          cfg,
        }),
        medium: bucketMaxItemsForEnrichment({
          sizeBucket: "medium",
          riskTier: "normal",
          effectiveBatchSize: effective,
          configuredBatchSize: configured,
          adaptiveBucketCap: this.effectiveBucketCapFor(
            mode,
            "medium",
            "normal",
            nowMs,
          ),
          cfg,
        }),
        long: bucketMaxItemsForEnrichment({
          sizeBucket: "long",
          riskTier: "normal",
          effectiveBatchSize: effective,
          configuredBatchSize: configured,
          adaptiveBucketCap: this.effectiveBucketCapFor(
            mode,
            "long",
            "normal",
            nowMs,
          ),
          cfg,
        }),
        high_risk: bucketMaxItemsForEnrichment({
          sizeBucket: "medium",
          riskTier: "high",
          effectiveBatchSize: effective,
          configuredBatchSize: configured,
          adaptiveBucketCap: this.effectiveBucketCapFor(
            mode,
            "medium",
            "high",
            nowMs,
          ),
          cfg,
        }),
      };
    };
    return {
      backfill: buildFor("backfill"),
      deep_analysis: buildFor("deep_analysis"),
    };
  }

  private recordTimingEvent(event: {
    atMs: number;
    kind: FillerWorkloadKind;
    candidateFetchMs?: number;
    llmBatchMs?: number;
    persistMs?: number;
    splits?: number;
    requests?: number;
    prefetchHit?: boolean;
    sizeBucket?: EnrichmentSizeBucket;
    riskTier?: "high" | "normal";
    batchItems?: number;
    batchMembers?: number;
    splitCauses?: FillerSplitCause[];
    isBatchCompletion?: boolean;
  }): void {
    let batchGapMs: number | null = null;
    if (event.isBatchCompletion) {
      if (this.lastBatchCompletedAtMs > 0 && event.atMs >= this.lastBatchCompletedAtMs) {
        const gap = event.atMs - this.lastBatchCompletedAtMs;
        if (gap <= FILLER_TIMING_WINDOW_MS) batchGapMs = gap;
      }
      this.lastBatchCompletedAtMs = event.atMs;
    }
    this.timingEvents.push({
      atMs: event.atMs,
      kind: event.kind,
      candidateFetchMs: Math.max(0, Math.round(event.candidateFetchMs ?? 0)),
      llmBatchMs: Math.max(0, Math.round(event.llmBatchMs ?? 0)),
      persistMs: Math.max(0, Math.round(event.persistMs ?? 0)),
      batchGapMs,
      splits: Math.max(0, event.splits ?? 0),
      requests: Math.max(0, event.requests ?? 0),
      prefetchHit: Boolean(event.prefetchHit),
      sizeBucket: event.sizeBucket,
      riskTier: event.riskTier,
      batchItems: event.batchItems,
      batchMembers: event.batchMembers,
      splitCauses: event.splitCauses?.length ? [...event.splitCauses] : undefined,
      isBatchCompletion: Boolean(event.isBatchCompletion),
    });
    const cutoff = event.atMs - FILLER_TIMING_WINDOW_MS;
    while (
      this.timingEvents.length > 0 &&
      this.timingEvents[0]!.atMs < cutoff
    ) {
      this.timingEvents.shift();
    }
    if (this.timingEvents.length > MAX_FILLER_TIMING_EVENTS) {
      this.timingEvents.splice(
        0,
        this.timingEvents.length - MAX_FILLER_TIMING_EVENTS,
      );
    }
  }

  private buildCycleTiming15m(nowMs: number, cfg: FillerConfig = this.config()) {
    const cutoff = nowMs - FILLER_TIMING_WINDOW_MS;
    while (
      this.timingEvents.length > 0 &&
      this.timingEvents[0]!.atMs < cutoff
    ) {
      this.timingEvents.shift();
    }
    let fetchCount = 0;
    let fetchSum = 0;
    let llmCount = 0;
    let llmSum = 0;
    let persistCount = 0;
    let persistSum = 0;
    let gapCount = 0;
    let gapSum = 0;
    let maxGap = 0;
    let splits15m = 0;
    let requests15m = 0;
    let prefetchHits15m = 0;
    let prefetchMisses15m = 0;

    type BucketAcc = {
      batches: number;
      requests: number;
      splits: number;
      llmMsSum: number;
      llmCount: number;
      itemsSum: number;
      itemsCount: number;
      highRiskBatches: number;
      highRiskSplits: number;
      causes: Partial<Record<FillerSplitCause, number>>;
    };
    const makeBucketAcc = (): BucketAcc => ({
      batches: 0,
      requests: 0,
      splits: 0,
      llmMsSum: 0,
      llmCount: 0,
      itemsSum: 0,
      itemsCount: 0,
      highRiskBatches: 0,
      highRiskSplits: 0,
      causes: {},
    });
    const bucketAccs: Record<EnrichmentSizeBucket, BucketAcc> = {
      short: makeBucketAcc(),
      medium: makeBucketAcc(),
      long: makeBucketAcc(),
      ultra_long: makeBucketAcc(),
    };

    type KindAcc = {
      batches: number;
      requests: number;
      splits: number;
      llmMsSum: number;
      llmCount: number;
      itemsSum: number;
      itemsCount: number;
      membersSum: number;
      membersCount: number;
      causes: Partial<Record<FillerSplitCause, number>>;
    };
    const makeKindAcc = (): KindAcc => ({
      batches: 0,
      requests: 0,
      splits: 0,
      llmMsSum: 0,
      llmCount: 0,
      itemsSum: 0,
      itemsCount: 0,
      membersSum: 0,
      membersCount: 0,
      causes: {},
    });
    const kindAccs: Record<FillerWorkloadKind, KindAcc> = {
      backfill: makeKindAcc(),
      deep_analysis: makeKindAcc(),
      duplicate_detection: makeKindAcc(),
      market_content: makeKindAcc(),
    };
    const splitCauses15m: Partial<Record<FillerSplitCause, number>> = {};

    for (const ev of this.timingEvents) {
      if (ev.candidateFetchMs > 0 || ev.prefetchHit) {
        fetchCount += 1;
        fetchSum += ev.candidateFetchMs;
        if (ev.prefetchHit) prefetchHits15m += 1;
        else prefetchMisses15m += 1;
      }
      if (ev.llmBatchMs > 0) {
        llmCount += 1;
        llmSum += ev.llmBatchMs;
      }
      if (ev.persistMs > 0) {
        persistCount += 1;
        persistSum += ev.persistMs;
      }
      if (ev.batchGapMs !== null) {
        gapCount += 1;
        gapSum += ev.batchGapMs;
        if (ev.batchGapMs > maxGap) maxGap = ev.batchGapMs;
      }
      splits15m += ev.splits;
      requests15m += ev.requests;

      if (ev.splitCauses) {
        for (const cause of ev.splitCauses) {
          splitCauses15m[cause] = (splitCauses15m[cause] ?? 0) + 1;
        }
      }

      if (ev.isBatchCompletion || ev.requests > 0 || ev.splits > 0) {
        const ka = kindAccs[ev.kind];
        if (ev.isBatchCompletion) ka.batches += 1;
        ka.requests += ev.requests;
        ka.splits += ev.splits;
        if (ev.llmBatchMs > 0) {
          ka.llmMsSum += ev.llmBatchMs;
          ka.llmCount += 1;
        }
        if (typeof ev.batchItems === "number" && ev.batchItems > 0) {
          ka.itemsSum += ev.batchItems;
          ka.itemsCount += 1;
        }
        if (typeof ev.batchMembers === "number" && ev.batchMembers > 0) {
          ka.membersSum += ev.batchMembers;
          ka.membersCount += 1;
        }
        if (ev.splitCauses) {
          for (const cause of ev.splitCauses) {
            ka.causes[cause] = (ka.causes[cause] ?? 0) + 1;
          }
        }
      }

      if (ev.sizeBucket) {
        const ba = bucketAccs[ev.sizeBucket];
        ba.batches += 1;
        ba.requests += ev.requests;
        ba.splits += ev.splits;
        if (ev.llmBatchMs > 0) {
          ba.llmMsSum += ev.llmBatchMs;
          ba.llmCount += 1;
        }
        if (typeof ev.batchItems === "number" && ev.batchItems > 0) {
          ba.itemsSum += ev.batchItems;
          ba.itemsCount += 1;
        }
        if (ev.riskTier === "high") {
          ba.highRiskBatches += 1;
          ba.highRiskSplits += ev.splits;
        }
        if (ev.splitCauses) {
          for (const cause of ev.splitCauses) {
            ba.causes[cause] = (ba.causes[cause] ?? 0) + 1;
          }
        }
      }
    }

    const formatBucket = (acc: BucketAcc) => ({
      batches: acc.batches,
      requests: acc.requests,
      splits: acc.splits,
      splitRate:
        acc.requests > 0
          ? Number((acc.splits / acc.requests).toFixed(4))
          : null,
      avgLlmBatchMs:
        acc.llmCount > 0 ? Math.round(acc.llmMsSum / acc.llmCount) : null,
      avgItemsPerBatch:
        acc.itemsCount > 0
          ? Number((acc.itemsSum / acc.itemsCount).toFixed(2))
          : null,
      highRiskBatches: acc.highRiskBatches,
      highRiskSplits: acc.highRiskSplits,
      causes: acc.causes,
    });
    const sizeBucketStats = {
      short: formatBucket(bucketAccs.short),
      medium: formatBucket(bucketAccs.medium),
      long: formatBucket(bucketAccs.long),
      ultra_long: formatBucket(bucketAccs.ultra_long),
    };

    const formatKind = (acc: KindAcc) => ({
      batches: acc.batches,
      requests: acc.requests,
      splits: acc.splits,
      splitRate:
        acc.requests > 0
          ? Number((acc.splits / acc.requests).toFixed(4))
          : null,
      avgLlmBatchMs:
        acc.llmCount > 0 ? Math.round(acc.llmMsSum / acc.llmCount) : null,
      avgItemsPerBatch:
        acc.itemsCount > 0
          ? Number((acc.itemsSum / acc.itemsCount).toFixed(2))
          : null,
      ...(acc.membersCount > 0
        ? {
            avgMembersPerBatch: Number(
              (acc.membersSum / acc.membersCount).toFixed(2),
            ),
          }
        : {}),
      causes: acc.causes,
    });
    const byKind = {
      backfill: formatKind(kindAccs.backfill),
      deep_analysis: formatKind(kindAccs.deep_analysis),
      duplicate_detection: formatKind(kindAccs.duplicate_detection),
      market_content: formatKind(kindAccs.market_content),
    };

    const activeInFlightItems =
      this.inFlightItemIdsByKind.backfill.size +
      this.inFlightItemIdsByKind.deep_analysis.size +
      this.inFlightItemIdsByKind.duplicate_detection.size;

    return {
      windowSeconds: Math.round(FILLER_TIMING_WINDOW_MS / 1_000),
      activeDispatchCount: this.activeDispatchCount,
      activeInFlightItems,
      duplicateSkipsTotal: this.totalDuplicateSkips,
      avgCandidateFetchMs: fetchCount > 0 ? Math.round(fetchSum / fetchCount) : null,
      avgLlmBatchMs: llmCount > 0 ? Math.round(llmSum / llmCount) : null,
      avgPersistMs: persistCount > 0 ? Math.round(persistSum / persistCount) : null,
      avgBatchGapMs: gapCount > 0 ? Math.round(gapSum / gapCount) : null,
      maxBatchGapMs: gapCount > 0 ? maxGap : null,
      prefetchHits15m,
      prefetchMisses15m,
      requests15m,
      splits15m,
      splitRate15m:
        requests15m > 0 ? Number((splits15m / requests15m).toFixed(4)) : null,
      splitCauses15m,
      byKind,
      sizeBucketStats,
      adaptiveBucketCaps: this.adaptiveBucketCapsSnapshot(cfg, nowMs),
    };
  }

  private isAdaptiveHealthy(
    kind: "backfill" | "deep_analysis" | "duplicate_detection",
  ): { provenHealthy: boolean; degraded: boolean; successRate: number | null } {
    const category = this.todayRunCounters[kind];
    const categoryAttempts = category.processed + category.failed;
    if (categoryAttempts >= ADAPTIVE_BATCH_HEALTHY_MIN_ATTEMPTS) {
      const rate = category.processed / categoryAttempts;
      return {
        provenHealthy: rate >= ADAPTIVE_BATCH_HEALTHY_SUCCESS_RATE,
        degraded: rate < ADAPTIVE_BATCH_HEALTHY_SUCCESS_RATE,
        successRate: rate,
      };
    }
    let totalProcessed = 0;
    let totalFailed = 0;
    for (const k of FILLER_WORKLOAD_ORDER) {
      totalProcessed += this.todayRunCounters[k].processed;
      totalFailed += this.todayRunCounters[k].failed;
    }
    const totalAttempts = totalProcessed + totalFailed;
    if (totalAttempts >= ADAPTIVE_BATCH_HEALTHY_MIN_ATTEMPTS) {
      const rate = totalProcessed / totalAttempts;
      return {
        provenHealthy: rate >= ADAPTIVE_BATCH_HEALTHY_SUCCESS_RATE,
        degraded: rate < ADAPTIVE_BATCH_HEALTHY_SUCCESS_RATE,
        successRate: rate,
      };
    }
    return { provenHealthy: false, degraded: false, successRate: null };
  }

  private effectiveBatchSizeFor(
    kind: "backfill" | "deep_analysis" | "duplicate_detection",
    configuredBatchSize: number,
    nowMs: number,
  ): number {
    const health = this.isAdaptiveHealthy(kind);
    const legacyCap = Math.min(
      configuredBatchSize,
      LEGACY_FALLBACK_BATCH_SIZE[kind],
    );
    const ceiling = health.degraded ? legacyCap : configuredBatchSize;
    const state = this.adaptiveBatchState[kind];
    if (!state) return ceiling;
    if (nowMs - state.shrunkAtMs >= ADAPTIVE_BATCH_STALE_RESET_MS) {
      delete this.adaptiveBatchState[kind];
      return ceiling;
    }
    return Math.max(1, Math.min(ceiling, state.limit));
  }

  private recordBatchTimeoutShrink(
    kind: "backfill" | "deep_analysis" | "duplicate_detection",
    timedOutSliceSize: number,
    configuredBatchSize: number,
    cfg: Pick<FillerConfig, "adaptiveHealthyFloor" | "adaptiveDegradedFloor">,
    nowMs: number,
    cause: "timeout" | "truncation" = "timeout",
  ): void {
    const healthyFloor = Math.min(
      configuredBatchSize,
      cfg.adaptiveHealthyFloor,
    );
    const degradedFloor = Math.min(healthyFloor, cfg.adaptiveDegradedFloor);
    const health = this.isAdaptiveHealthy(kind);
    const legacyCap = Math.min(
      configuredBatchSize,
      LEGACY_FALLBACK_BATCH_SIZE[kind],
    );
    const existing = this.adaptiveBatchState[kind];
    const withinTimeoutWindow =
      existing != null &&
      existing.lastTimeoutAtMs > 0 &&
      nowMs - existing.lastTimeoutAtMs <=
        ADAPTIVE_BATCH_HEALTHY_TIMEOUT_WINDOW_MS;
    const recentTimeoutCount = withinTimeoutWindow
      ? existing.recentTimeoutCount + 1
      : 1;

    if (health.provenHealthy) {
      const currentLimit = existing?.limit ?? configuredBatchSize;
      // When success rate is >=95%, tolerate a single isolated transient timeout
      // so one outlier does not throttle throughput across the next cycles.
      // Output truncation (TRUNCATED_JSON/INVALID_JSON) steps down immediately.
      if (
        cause === "timeout" &&
        recentTimeoutCount < ADAPTIVE_BATCH_HEALTHY_TIMEOUT_THRESHOLD
      ) {
        this.adaptiveBatchState[kind] = {
          limit: currentLimit,
          cleanStreak: 0,
          shrunkAtMs: existing?.shrunkAtMs ?? nowMs,
          recentTimeoutCount,
          lastTimeoutAtMs: nowMs,
        };
        return;
      }
      // Output truncation or sustained timeouts while >=95%: step down gently (-2)
      // and hold at healthyFloor (default 10, the proven R8 stable tier).
      const steppedLimit = Math.max(
        healthyFloor,
        Math.min(
          configuredBatchSize,
          Math.min(currentLimit, timedOutSliceSize) - 2,
        ),
      );
      this.adaptiveBatchState[kind] = {
        limit: steppedLimit,
        cleanStreak: 0,
        shrunkAtMs: nowMs,
        recentTimeoutCount: 0,
        lastTimeoutAtMs: nowMs,
      };
      return;
    }

    // Cold start (<5 attempts) or degraded (<95% success): fall back below legacy
    // tier and halve to stop timeout/truncation loops, floored at degradedFloor (4).
    const cap = health.degraded ? legacyCap : configuredBatchSize;
    const nextLimit = Math.max(
      degradedFloor,
      Math.min(cap, Math.floor(timedOutSliceSize / 2)),
    );
    this.adaptiveBatchState[kind] = {
      limit: existing ? Math.min(existing.limit, nextLimit) : nextLimit,
      cleanStreak: 0,
      shrunkAtMs: nowMs,
      recentTimeoutCount,
      lastTimeoutAtMs: nowMs,
    };
  }

  private recordCleanBatchSuccess(
    kind: "backfill" | "deep_analysis" | "duplicate_detection",
    configuredBatchSize: number,
    cfg: Pick<FillerConfig, "adaptiveHealthyFloor" | "adaptiveDegradedFloor">,
    nowMs: number,
  ): void {
    const state = this.adaptiveBatchState[kind];
    if (!state) return;
    state.cleanStreak += 1;
    if (state.cleanStreak >= ADAPTIVE_BATCH_CLEAN_RECOVERY_STREAK) {
      const health = this.isAdaptiveHealthy(kind);
      const healthyFloor = Math.min(
        configuredBatchSize,
        cfg.adaptiveHealthyFloor,
      );
      const step = health.degraded ? 1 : 2;
      const nextCandidate = health.provenHealthy
        ? Math.max(healthyFloor, state.limit + step)
        : state.limit + step;
      const nextLimit = Math.min(configuredBatchSize, nextCandidate);
      if (nextLimit >= configuredBatchSize) {
        delete this.adaptiveBatchState[kind];
      } else {
        this.adaptiveBatchState[kind] = {
          limit: nextLimit,
          cleanStreak: 0,
          shrunkAtMs: nowMs,
          recentTimeoutCount: 0,
          lastTimeoutAtMs: 0,
        };
      }
    }
  }

  private ensureStatsDay(now: Date) {
    const dayKey = now.toISOString().slice(0, 10);
    if (this.statsUtcDay !== dayKey) {
      this.statsUtcDay = dayKey;
      this.todayRunCounters = createEmptyRunCounters();
    }
  }

  private recordCategoryRunStats(
    kind: FillerWorkloadKind,
    delta: Pick<FillerRunResult, "processed" | "failed" | "splits" | "requests">,
    now: Date,
  ) {
    this.ensureStatsDay(now);
    const target = this.todayRunCounters[kind];
    target.processed += Math.max(0, delta.processed);
    target.failed += Math.max(0, delta.failed);
    target.splits += Math.max(0, delta.splits);
    target.requests += Math.max(0, delta.requests);
    if (
      delta.processed > 0 ||
      delta.failed > 0 ||
      delta.splits > 0 ||
      delta.requests > 0
    ) {
      this.lastBatchAt = now.toISOString();
    }
  }

  private recordCategoryError(
    kind: FillerWorkloadKind,
    code: string,
    reason: string,
    at: Date,
  ) {
    const list = this.lastErrorsByCategory[kind];
    list.unshift({
      code: (code || "UNKNOWN_ERROR").slice(0, 64),
      at: at.toISOString(),
      reason: sanitizeFillerErrorReason(reason),
    });
    if (list.length > MAX_LAST_ERRORS_PER_CATEGORY) {
      list.length = MAX_LAST_ERRORS_PER_CATEGORY;
    }
  }

  private buildTodayRunStats(now: Date) {
    this.ensureStatsDay(now);
    const byCategory: Record<FillerWorkloadKind, FillerCategoryRunStats> = {
      backfill: toCategoryRunStats(this.todayRunCounters.backfill),
      deep_analysis: toCategoryRunStats(this.todayRunCounters.deep_analysis),
      duplicate_detection: toCategoryRunStats(
        this.todayRunCounters.duplicate_detection,
      ),
      market_content: toCategoryRunStats(this.todayRunCounters.market_content),
    };
    const totalCounters: FillerCategoryRunCounters = {
      processed: 0,
      failed: 0,
      splits: 0,
      requests: 0,
    };
    for (const kind of FILLER_WORKLOAD_ORDER) {
      const c = this.todayRunCounters[kind];
      totalCounters.processed += c.processed;
      totalCounters.failed += c.failed;
      totalCounters.splits += c.splits;
      totalCounters.requests += c.requests;
    }
    return {
      todayRunStatsByCategory: byCategory,
      todayRunStatsSummary: toCategoryRunStats(totalCounters),
      todayRunStatsNote: "in_memory_utc_day_resets_on_restart" as const,
      lastCycleAt: this.lastCycleAt,
      lastBatchAt: this.lastBatchAt,
      lastErrors: {
        backfill: [...this.lastErrorsByCategory.backfill],
        deep_analysis: [...this.lastErrorsByCategory.deep_analysis],
        duplicate_detection: [...this.lastErrorsByCategory.duplicate_detection],
        market_content: [...this.lastErrorsByCategory.market_content],
      },
    };
  }

  private nextAutoCandidates(cfg: FillerConfig): FillerWorkloadKind[] {
    const ring = buildWeightedRotationRing(cfg.rotationWeights, cfg.switches);
    if (ring.length === 0) return [];
    const primary = ring[this.autoRotationCursor % ring.length]!;
    this.autoRotationCursor = (this.autoRotationCursor + 1) % ring.length;
    const enabledOthers = FILLER_WORKLOAD_ORDER.filter(
      (kind) => kind !== primary && cfg.switches[kind],
    ).sort((left, right) => {
      const leftLast = this.lastRunAtByKind[left] ?? -1;
      const rightLast = this.lastRunAtByKind[right] ?? -1;
      if (leftLast !== rightLast) return leftLast - rightLast;
      return (
        FILLER_WORKLOAD_ORDER.indexOf(left) -
        FILLER_WORKLOAD_ORDER.indexOf(right)
      );
    });
    return [primary, ...enabledOthers];
  }

  config(env: Record<string, string | undefined> = process.env): FillerConfig {
    return fillerConfigFromEnv(env);
  }

  async fillerStatus(now = new Date()) {
    const cfg = this.config();
    const publicWhere = publicFillerItemWhere();
    const dayStart = utcDayStart(now);
    const weekStart = utcWeekStart(now);
    const canQueryItem = typeof this.prisma.item?.count === "function";
    const canQueryBrief = typeof this.prisma.aiBrief?.count === "function";
    const canGroupRuns = typeof this.prisma.aiRun?.groupBy === "function";

    const priceGuideSlotStarts = MARKET_CONTENT_SEGMENTS.map((_, index) =>
      marketBriefDbPeriodStart("price_guide", dayStart, index),
    );
    const weeklyReportSlotStarts = MARKET_CONTENT_SEGMENTS.map((_, index) =>
      marketBriefDbPeriodStart("weekly_report", weekStart, index),
    );

    const recentWindowStart = new Date(
      Math.max(dayStart.getTime(), now.getTime() - FILLER_SETTLED_RATE_WINDOW_MS),
    );

    const [
      publicTotal,
      backfillRemaining,
      deepAnalysisDone,
      duplicateDone,
      priceGuidesToday,
      weeklyReportsThisWeek,
      todayTaskRuns,
      recentTaskRuns,
    ] = await Promise.all([
      canQueryItem
        ? this.prisma.item.count({ where: publicWhere }).catch(() => 0)
        : Promise.resolve(0),
      canQueryItem
        ? this.prisma.item
            .count({
              where: {
                ...backfillNeedsWorkWhere(),
                classifications: {
                  none: { classifierType: FILLER_CLASSIFIER_TYPES.backfill },
                },
              },
            })
            .catch(() => 0)
        : Promise.resolve(0),
      canQueryItem
        ? this.prisma.item
            .count({
              where: {
                ...publicWhere,
                classifications: {
                  some: {
                    classifierType: FILLER_CLASSIFIER_TYPES.deep_analysis,
                  },
                },
              },
            })
            .catch(() => 0)
        : Promise.resolve(0),
      canQueryItem
        ? this.prisma.item
            .count({
              where: {
                ...publicWhere,
                classifications: {
                  some: {
                    classifierType: FILLER_CLASSIFIER_TYPES.duplicate_detection,
                  },
                },
              },
            })
            .catch(() => 0)
        : Promise.resolve(0),
      canQueryBrief
        ? this.prisma.aiBrief
            .count({
              where: {
                period: MARKET_BRIEF_DB_PERIOD,
                periodStart: { in: priceGuideSlotStarts },
              },
            })
            .catch(() => 0)
        : Promise.resolve(0),
      canQueryBrief
        ? this.prisma.aiBrief
            .count({
              where: {
                period: MARKET_BRIEF_DB_PERIOD,
                periodStart: { in: weeklyReportSlotStarts },
              },
            })
            .catch(() => 0)
        : Promise.resolve(0),
      canGroupRuns
        ? this.prisma.aiRun
            .groupBy({
              by: ["task", "status"],
              where: {
                quotaGroup: MEGASEEK_DAILY_GROUP,
                startedAt: { gte: dayStart },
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
      canGroupRuns
        ? this.prisma.aiRun
            .groupBy({
              by: ["task", "status"],
              where: {
                quotaGroup: MEGASEEK_DAILY_GROUP,
                task: { in: [...FILLER_AI_TASKS] },
                startedAt: { gte: recentWindowStart, lte: now },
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
    ]);

    const taskTokenMap = new Map<string, number>();
    const taskSettledMap = new Map<string, number>();
    const taskUncertainMap = new Map<string, number>();
    for (const row of todayTaskRuns as Array<{
      task: string;
      status?: string | null;
      _sum?: {
        quotaReservation?: number | null;
        inputTokens?: number | null;
        outputTokens?: number | null;
      };
    }>) {
      const reserved = Number(row._sum?.quotaReservation ?? 0);
      const measured =
        Number(row._sum?.inputTokens ?? 0) + Number(row._sum?.outputTokens ?? 0);
      const status = row.status ?? "succeeded";
      taskTokenMap.set(row.task, (taskTokenMap.get(row.task) ?? 0) + reserved);
      if (status === "failed") {
        const settled = measured > 0 ? Math.min(reserved, measured) : 0;
        const uncertain = Math.max(0, reserved - settled);
        taskSettledMap.set(
          row.task,
          (taskSettledMap.get(row.task) ?? 0) + settled,
        );
        taskUncertainMap.set(
          row.task,
          (taskUncertainMap.get(row.task) ?? 0) + uncertain,
        );
      } else if (status !== "running" && status !== "cached") {
        taskSettledMap.set(
          row.task,
          (taskSettledMap.get(row.task) ?? 0) + reserved,
        );
      }
    }

    let recentWindowSettledTokens = 0;
    for (const row of recentTaskRuns as Array<{
      task: string;
      status?: string | null;
      _sum?: {
        quotaReservation?: number | null;
        inputTokens?: number | null;
        outputTokens?: number | null;
      };
    }>) {
      if (!FILLER_AI_TASK_SET.has(row.task)) continue;
      const reserved = Number(row._sum?.quotaReservation ?? 0);
      const measured =
        Number(row._sum?.inputTokens ?? 0) + Number(row._sum?.outputTokens ?? 0);
      const status = row.status ?? "succeeded";
      if (status === "failed") {
        if (measured > 0) {
          recentWindowSettledTokens += Math.min(reserved, measured);
        }
      } else if (status !== "running" && status !== "cached") {
        recentWindowSettledTokens += reserved;
      }
    }
    const effectiveRecentWindowMs = Math.max(
      60_000,
      now.getTime() - recentWindowStart.getTime(),
    );
    const settledRatePerDay =
      recentWindowSettledTokens > 0
        ? Math.round(
            (recentWindowSettledTokens / effectiveRecentWindowMs) * 86_400_000,
          )
        : null;

    const totalMarketTargets = MARKET_CONTENT_SEGMENTS.length * 2;
    const processedMarketTargets = Math.min(
      totalMarketTargets,
      priceGuidesToday + weeklyReportsThisWeek,
    );
    const backfillProcessed = Math.max(0, publicTotal - backfillRemaining);
    const deepAnalysisRemaining = Math.max(0, publicTotal - deepAnalysisDone);
    const duplicateRemaining = Math.max(0, publicTotal - duplicateDone);

    const todayTokensByCategory = {
      backfill:
        (taskTokenMap.get("translation") ?? 0) +
        (taskTokenMap.get("classification") ?? 0),
      deep_analysis: taskTokenMap.get("bulk_filter") ?? 0,
      duplicate_detection: taskTokenMap.get("cross_validation") ?? 0,
      market_content: taskTokenMap.get("market_analysis") ?? 0,
    };
    const todaySettledTokensByCategory = {
      backfill:
        (taskSettledMap.get("translation") ?? 0) +
        (taskSettledMap.get("classification") ?? 0),
      deep_analysis: taskSettledMap.get("bulk_filter") ?? 0,
      duplicate_detection: taskSettledMap.get("cross_validation") ?? 0,
      market_content: taskSettledMap.get("market_analysis") ?? 0,
    };
    const todayUncertainTokensByCategory = {
      backfill:
        (taskUncertainMap.get("translation") ?? 0) +
        (taskUncertainMap.get("classification") ?? 0),
      deep_analysis: taskUncertainMap.get("bulk_filter") ?? 0,
      duplicate_detection: taskUncertainMap.get("cross_validation") ?? 0,
      market_content: taskUncertainMap.get("market_analysis") ?? 0,
    };
    const todayFillerTokens = Object.values(todayTokensByCategory).reduce(
      (sum, value) => sum + value,
      0,
    );
    const todayFillerSettledTokens = Object.values(
      todaySettledTokensByCategory,
    ).reduce((sum, value) => sum + value, 0);
    const todayFillerUncertainTokens = Object.values(
      todayUncertainTokensByCategory,
    ).reduce((sum, value) => sum + value, 0);

    const runStats = this.buildTodayRunStats(now);
    const nowMs = now.getTime();
    let marketRetryBackoffCount = 0;
    for (const entry of this.failedMarketTargetCooldowns.values()) {
      if (entry.until > nowMs) marketRetryBackoffCount += 1;
    }
    const opsSwitches = readAiOpsSwitches();
    let effectiveBgConcurrency = opsSwitches.backgroundMaxConcurrency;
    let borrowedSlot = false;
    let borrowBlockedReason: string | null = null;
    let slotUtilization15m: ReturnType<
      NonNullable<AiGatewayService["globalAdmission"]>["slotUtilizationSnapshot"]
    > | null = null;
    if (typeof this.gateway.globalAdmission?.effectiveLimits === "function") {
      this.gateway.globalAdmission.setBackgroundMaxConcurrency(
        opsSwitches.backgroundMaxConcurrency,
      );
      this.gateway.globalAdmission.setBackgroundRpmLimit(
        opsSwitches.backgroundRpmLimit,
      );
      this.gateway.globalAdmission.setIdleSlotBorrowEnabled(
        opsSwitches.idleSlotBorrowEnabled,
      );
      const currentQuotaState =
        typeof this.gateway.tokenBucketSnapshot === "function"
          ? this.gateway.tokenBucketSnapshot(nowMs).quotaState
          : "normal";
      const admissionLimits = this.gateway.globalAdmission.effectiveLimits(
        currentQuotaState,
        nowMs,
      );
      effectiveBgConcurrency = admissionLimits.effectiveBgConcurrency;
      borrowedSlot = admissionLimits.borrowedSlot;
      borrowBlockedReason = admissionLimits.borrowBlockedReason;
      if (
        typeof this.gateway.globalAdmission.slotUtilizationSnapshot ===
        "function"
      ) {
        slotUtilization15m = this.gateway.globalAdmission.slotUtilizationSnapshot(
          nowMs,
          currentQuotaState,
        );
      }
    }

    return {
      enabled: cfg.enabled,
      switches: cfg.switches,
      successRate: runStats.todayRunStatsSummary.successRate,
      recentHourSettledTokens: recentWindowSettledTokens,
      settledRatePerDay,
      effectiveBgConcurrency,
      borrowedSlot,
      borrowBlockedReason,
      slotUtilization15m,
      cycleTiming15m: this.buildCycleTiming15m(nowMs, cfg),
      adaptiveBatchSizes: {
        backfill: this.effectiveBatchSizeFor("backfill", cfg.backfillBatchSize, nowMs),
        deep_analysis: this.effectiveBatchSizeFor(
          "deep_analysis",
          cfg.deepAnalysisBatchSize,
          nowMs,
        ),
        duplicate_detection: this.effectiveBatchSizeFor(
          "duplicate_detection",
          cfg.duplicateGroupBatchSize,
          nowMs,
        ),
      },
      marketRetryBackoffCount,
      queues: {
        backfill: {
          enabled: cfg.switches.backfill,
          total: publicTotal,
          processed: backfillProcessed,
          remaining: backfillRemaining,
        },
        deep_analysis: {
          enabled: cfg.switches.deep_analysis,
          total: publicTotal,
          processed: deepAnalysisDone,
          remaining: deepAnalysisRemaining,
        },
        duplicate_detection: {
          enabled: cfg.switches.duplicate_detection,
          total: publicTotal,
          processed: duplicateDone,
          remaining: duplicateRemaining,
        },
        market_content: {
          enabled: cfg.switches.market_content,
          total: totalMarketTargets,
          processed: processedMarketTargets,
          remaining: Math.max(0, totalMarketTargets - processedMarketTargets),
        },
      },
      todayTokensByCategory,
      todaySettledTokensByCategory,
      todayUncertainTokensByCategory,
      todayFillerTokens,
      todayFillerSettledTokens,
      todayFillerUncertainTokens,
      ...runStats,
    };
  }

  async runFillerCycle(options: {
    kind?: FillerWorkloadKind | "auto";
    maxBatches?: number;
    shouldContinue?: () => boolean;
    foregroundActive?: boolean;
    freshPendingCount?: number;
    now?: Date;
    pendingHumanReviews?: number;
    coreApiP95Ms?: number;
    coreApiBaselineP95Ms?: number;
    coreLatencyDegradedMinutes?: number;
    reconciliationDriftRatio?: number;
    rate429CountLast15m?: number;
    upstreamOutageOrCircuitOpen?: boolean;
    eligibleRequestCount?: number;
  } = {}): Promise<FillerRunResult> {
    const requestedKind = options.kind ?? "auto";
    const cfg = this.config();
    const opsSwitches = readAiOpsSwitches();
    const status =
      typeof this.gateway.fillerQuotaSnapshot === "function"
        ? await this.gateway.fillerQuotaSnapshot(options.now ?? new Date())
        : await this.gateway.resourceStatus();
    const quotaState: GatewayQuotaState =
      "quotaState" in status &&
      (status.quotaState === "normal" ||
        status.quotaState === "degraded" ||
        status.quotaState === "stopped")
        ? status.quotaState
        : status.available
          ? "normal"
          : "stopped";

    if (options.foregroundActive || (options.freshPendingCount ?? 0) >= 50) {
      const surgePolicy = evaluateSurgeAndPreemption({
        freshPendingCount: options.freshPendingCount ?? 0,
        foregroundActive: options.foregroundActive,
      });
      if (surgePolicy.pauseBacklog) {
        return {
          kind: requestedKind,
          skipped: surgePolicy.reason,
          quotaState,
          processed: 0,
          failed: 0,
          splits: 0,
          requests: 0,
          interrupted: false,
          details: { surgePolicy },
        };
      }
    }

    if (opsSwitches.egressDisabled) {
      return {
        kind: requestedKind,
        skipped: "egress_disabled",
        stopped: true,
        quotaState,
        processed: 0,
        failed: 0,
        splits: 0,
        requests: 0,
        interrupted: false,
      };
    }

    if (opsSwitches.backgroundDisabled) {
      return {
        kind: requestedKind,
        skipped: "background_disabled",
        stopped: true,
        quotaState,
        processed: 0,
        failed: 0,
        splits: 0,
        requests: 0,
        interrupted: false,
      };
    }

    if (!cfg.enabled) {
      return {
        kind: requestedKind,
        skipped: "filler_disabled",
        quotaState,
        processed: 0,
        failed: 0,
        splits: 0,
        requests: 0,
        interrupted: false,
      };
    }

    if (quotaState === "degraded" && opsSwitches.sprintDisabled) {
      return {
        kind: requestedKind,
        skipped: "quota_80_sprint_disabled",
        stopped: true,
        quotaState,
        quotaResetAt: "resetAt" in status ? String(status.resetAt ?? "") : undefined,
        processed: 0,
        failed: 0,
        splits: 0,
        requests: 0,
        interrupted: false,
      };
    }

    if (!status.configured) {
      return {
        kind: requestedKind,
        skipped: "ai_gateway_not_configured",
        quotaState,
        processed: 0,
        failed: 0,
        splits: 0,
        requests: 0,
        interrupted: false,
      };
    }

    if (quotaState === "stopped") {
      return {
        kind: requestedKind,
        skipped: "quota_95_stopped",
        stopped: true,
        quotaState,
        quotaResetAt: "resetAt" in status ? String(status.resetAt ?? "") : undefined,
        processed: 0,
        failed: 0,
        splits: 0,
        requests: 0,
        interrupted: false,
      };
    }

    // K16 conditional sprint & safety gates (blocks expansion on 80%-95% outside
    // late window / non-whitelisted, human review backlog, core latency degradation,
    // reconciliation drift > 1%, UTC midnight cutoff, burst 429, or upstream outage).
    const statusLedger =
      "ledger" in status && status.ledger
        ? (status.ledger as {
            effectiveLimit?: number;
            conservativeCommittedTokens?: number;
            safeAvailableTokens?: number;
            reconciliationDriftRatio?: number;
          })
        : undefined;
    const sprintPolicy = megaseekSprintPolicy();
    const effectiveNow = options.now ?? new Date();
    const inUtcCutoff =
      remainingUtcDaySeconds(effectiveNow) <=
      sprintPolicy.utcCutoffStopLongBatchSeconds;
    const hasK16Telemetry =
      quotaState === "degraded" ||
      inUtcCutoff ||
      options.now !== undefined ||
      options.pendingHumanReviews !== undefined ||
      options.coreApiP95Ms !== undefined ||
      options.reconciliationDriftRatio !== undefined ||
      options.rate429CountLast15m !== undefined ||
      options.upstreamOutageOrCircuitOpen !== undefined ||
      (statusLedger?.reconciliationDriftRatio ?? 0) > 0.01;
    if (hasK16Telemetry) {
      const effectiveLimit = statusLedger?.effectiveLimit ?? 100_000_000;
      const committed =
        statusLedger?.conservativeCommittedTokens ??
        (quotaState === "degraded" ? Math.ceil(effectiveLimit * 0.82) : 0);
      const safeAvailable =
        statusLedger?.safeAvailableTokens ??
        Math.max(0, effectiveLimit - committed - Math.ceil(effectiveLimit * 0.01));
      const requestedCategory =
        requestedKind === "market_content"
          ? "content"
          : requestedKind === "deep_analysis"
            ? "deep_analysis"
            : requestedKind === "duplicate_detection"
              ? "match"
              : "title";
      const sprintGate = evaluateMegaseekSprintAllowance({
        now: effectiveNow,
        effectiveDailyLimit: effectiveLimit,
        committedTokens: committed,
        safeAvailableTokens: safeAvailable,
        reconciliationDriftRatio:
          options.reconciliationDriftRatio ??
          statusLedger?.reconciliationDriftRatio ??
          0,
        egressDisabled: opsSwitches.egressDisabled,
        backgroundDisabled: opsSwitches.backgroundDisabled,
        sprintDisabled: opsSwitches.sprintDisabled,
        sprintShadow: sprintPolicy.sprintShadow,
        pendingHumanReviews: options.pendingHumanReviews ?? 0,
        coreApiP95Ms: options.coreApiP95Ms,
        coreApiBaselineP95Ms: options.coreApiBaselineP95Ms,
        coreLatencyDegradedMinutes: options.coreLatencyDegradedMinutes,
        rate429CountLast15m: options.rate429CountLast15m ?? 0,
        upstreamOutageOrCircuitOpen: options.upstreamOutageOrCircuitOpen ?? false,
        eligibleRequestCount: options.eligibleRequestCount ?? 1,
        requestedCategory,
      });

      const hardBlockers = sprintGate.blockers.filter(
        (b) =>
          b === "human_review_backlog" ||
          b === "core_latency_degraded" ||
          b === "reconciliation_drift_exceeded" ||
          b === "utc_midnight_cutoff" ||
          b === "burst_429_rate_limit" ||
          b === "upstream_outage_or_circuit_open" ||
          b === "empty_eligible_inventory" ||
          b === "quota_95_hard_stop" ||
          b === "quota_exhausted",
      );
      if (hardBlockers.length > 0 || (quotaState === "degraded" && !sprintGate.sprintAllowed)) {
        const primaryBlocker = hardBlockers[0] ?? sprintGate.blockers[0] ?? "sprint_blocked";
        return {
          kind: requestedKind,
          skipped: `k16_gate_${primaryBlocker}`,
          stopped: true,
          quotaState,
          quotaResetAt: "resetAt" in status ? String(status.resetAt ?? "") : undefined,
          processed: 0,
          failed: 0,
          splits: 0,
          requests: 0,
          interrupted: false,
          details: { sprintGate },
        };
      }
    }

    const candidates: FillerWorkloadKind[] =
      requestedKind === "auto"
        ? this.nextAutoCandidates(cfg)
        : [requestedKind];
    const maxBatches = Math.max(
      1,
      Math.min(12, Math.floor(options.maxBatches ?? cfg.maxBatchesPerCycle)),
    );
    const bgConcurrencyCeiling =
      opsSwitches.idleSlotBorrowEnabled &&
      opsSwitches.backgroundMaxConcurrency >= 2
        ? Math.min(
            MEGASEEK_MAX_CONCURRENCY,
            opsSwitches.backgroundMaxConcurrency + 1,
          )
        : opsSwitches.backgroundMaxConcurrency;
    const effectiveBatchConcurrency =
      quotaState === "degraded"
        ? 1
        : Math.max(1, Math.min(cfg.batchConcurrency, bgConcurrencyCeiling));
    const cycleStartedMs = Date.now();
    const cycleDeadlineMs = cycleStartedMs + cfg.cycleTimeBudgetMs;
    const boundedShouldContinue = () =>
      (options.shouldContinue ? options.shouldContinue() : true) &&
      Date.now() < cycleDeadlineMs;
    const useSyntheticNow = options.now !== undefined;
    const currentNow = () => (useSyntheticNow ? effectiveNow : new Date());
    const canStartNewTopLevelBatch = (alreadyDispatched: number) =>
      boundedShouldContinue() &&
      (alreadyDispatched === 0 ||
        cycleDeadlineMs - Date.now() >= NEW_BATCH_MIN_CYCLE_HEADROOM_MS);

    let primaryExecutedKind: FillerWorkloadKind | undefined;
    const pipelinedKinds: FillerWorkloadKind[] = [];
    let aggProcessed = 0;
    let aggFailed = 0;
    let aggSplits = 0;
    let aggRequests = 0;
    let aggInterrupted = false;
    let lastDetails: Record<string, unknown> | undefined;

    for (const kind of candidates) {
      if (!cfg.switches[kind]) continue;
      const remainingBatchBudget = Math.max(0, maxBatches - aggRequests);
      if (primaryExecutedKind && remainingBatchBudget <= 0) break;
      if (primaryExecutedKind && !canStartNewTopLevelBatch(aggRequests)) break;

      const kindStartMs = currentNow().getTime();
      this.lastRunAtByKind[kind] = kindStartMs;
      try {
        const result = await this.runWorkload(
          kind,
          cfg,
          quotaState,
          primaryExecutedKind ? remainingBatchBudget : maxBatches,
          effectiveBatchConcurrency,
          boundedShouldContinue,
          effectiveNow,
          currentNow,
          canStartNewTopLevelBatch,
        );
        const didWork =
          result.processed > 0 ||
          result.requests > 0 ||
          result.failed > 0;
        if (didWork || requestedKind !== "auto") {
          const finishedNow = currentNow();
          this.lastCycleAt = finishedNow.toISOString();
          if (didWork) {
            this.lastRunAtByKind[kind] = finishedNow.getTime();
          }
          if (!primaryExecutedKind) {
            primaryExecutedKind = kind;
          }
          pipelinedKinds.push(kind);
          aggProcessed += result.processed;
          aggFailed += result.failed;
          aggSplits += result.splits;
          aggRequests += result.requests;
          aggInterrupted = aggInterrupted || result.interrupted;
          lastDetails = result.details;

          // Explicit kind or multi-kind pipelining disabled or interrupted or
          // batch budget already filled: return immediately.
          if (
            requestedKind !== "auto" ||
            !cfg.pipelineMultiKind ||
            aggInterrupted ||
            aggRequests >= maxBatches ||
            !canStartNewTopLevelBatch(aggRequests)
          ) {
            return {
              ...result,
              kind: requestedKind,
              executedKind: primaryExecutedKind,
              processed: aggProcessed,
              failed: aggFailed,
              splits: aggSplits,
              requests: aggRequests,
              interrupted: aggInterrupted,
              ...(lastDetails || pipelinedKinds.length > 1
                ? {
                    details: {
                      ...(lastDetails ?? {}),
                      ...(pipelinedKinds.length > 1 ? { pipelinedKinds } : {}),
                    },
                  }
                : {}),
            };
          }
        }
      } catch (error) {
        const code = extractGatewayErrorCode(error);
        const detail = extractGatewayErrorDetails(error);
        const failedNow = currentNow();
        this.recordCategoryError(kind, detail.code, detail.reason, failedNow);
        this.lastCycleAt = failedNow.toISOString();
        if (code === "AI_BACKGROUND_QUOTA_STOPPED") {
          return {
            kind: requestedKind,
            executedKind: primaryExecutedKind ?? kind,
            skipped: "quota_95_stopped",
            stopped: true,
            quotaState: "stopped",
            quotaResetAt:
              "resetAt" in status ? String(status.resetAt ?? "") : undefined,
            processed: aggProcessed,
            failed: aggFailed,
            splits: aggSplits,
            requests: aggRequests,
            interrupted: true,
          };
        }
        if (primaryExecutedKind) {
          // Primary kind already banked results; return aggregated outcome cleanly.
          return {
            kind: requestedKind,
            executedKind: primaryExecutedKind,
            quotaState,
            processed: aggProcessed,
            failed: aggFailed,
            splits: aggSplits,
            requests: aggRequests,
            interrupted: true,
            details: {
              ...(lastDetails ?? {}),
              ...(pipelinedKinds.length > 1 ? { pipelinedKinds } : {}),
            },
          };
        }
        throw error;
      }
    }

    if (primaryExecutedKind) {
      return {
        kind: requestedKind,
        executedKind: primaryExecutedKind,
        quotaState,
        processed: aggProcessed,
        failed: aggFailed,
        splits: aggSplits,
        requests: aggRequests,
        interrupted: aggInterrupted,
        ...(lastDetails || pipelinedKinds.length > 1
          ? {
              details: {
                ...(lastDetails ?? {}),
                ...(pipelinedKinds.length > 1 ? { pipelinedKinds } : {}),
              },
            }
          : {}),
      };
    }

    this.lastCycleAt = currentNow().toISOString();
    return {
      kind: requestedKind,
      skipped: "no_pending_filler_work",
      quotaState,
      processed: 0,
      failed: 0,
      splits: 0,
      requests: 0,
      interrupted: false,
    };
  }

  private async runWorkload(
    kind: FillerWorkloadKind,
    cfg: FillerConfig,
    quotaState: GatewayQuotaState,
    maxBatches: number,
    batchConcurrency: number,
    shouldContinue?: () => boolean,
    now = new Date(),
    currentNow: () => Date = () => now,
    canStartNewBatch?: (dispatchedCount: number) => boolean,
  ): Promise<FillerRunResult> {
    if (kind === "backfill") {
      return this.runBackfillOrDeepAnalysis(
        "backfill",
        cfg,
        quotaState,
        maxBatches,
        batchConcurrency,
        shouldContinue,
        now,
        currentNow,
        canStartNewBatch,
      );
    }
    if (kind === "deep_analysis") {
      return this.runBackfillOrDeepAnalysis(
        "deep_analysis",
        cfg,
        quotaState,
        maxBatches,
        batchConcurrency,
        shouldContinue,
        now,
        currentNow,
        canStartNewBatch,
      );
    }
    if (kind === "duplicate_detection") {
      return this.runDuplicateDetection(
        cfg,
        quotaState,
        maxBatches,
        batchConcurrency,
        shouldContinue,
        now,
        currentNow,
        canStartNewBatch,
      );
    }
    return this.runMarketContent(
      cfg,
      quotaState,
      batchConcurrency,
      shouldContinue,
      now,
      currentNow,
    );
  }

  private async recordFailedAttemptMarker(
    itemId: string,
    classifierType: string,
    reason: string,
    now: Date,
  ) {
    try {
      await this.prisma.itemClassification.create({
        data: {
          itemId,
          classifierType,
          modelVersion: "filler_attempt_failed_v1",
          result: {
            failedAt: now.toISOString(),
            reason: reason.slice(0, 300),
          } as Prisma.InputJsonValue,
          confidence: 0,
          conflict: false,
          createdAt: now,
        },
      });
    } catch (error) {
      this.logger.warn(
        `Failed to write filler cooldown marker (${classifierType}) for item ${itemId}: ${String(error).slice(0, 200)}`,
      );
    }
  }

  private async peerStatsByItemId(
    items: readonly Pick<
      PublicFillerItemRow,
      | "id"
      | "productId"
      | "titleRaw"
      | "normalizedTitle"
      | "conditionGrade"
      | "categoryIp"
      | "categoryToyType"
    >[],
    cacheTtlMs = 0,
    nowMs = Date.now(),
  ) {
    const productIds = [
      ...new Set(
        items
          .map((item) => item.productId)
          .filter((id): id is string => typeof id === "string" && id.length > 0),
      ),
    ];
    const bucketKeys = [
      ...new Set(
        items.map((item) => {
          const effectiveToyType =
            item.categoryToyType !== ToyType.unknown
              ? item.categoryToyType
              : (classifyText(item.titleRaw).categoryToyType as ToyType);
          return `${item.categoryIp}:${effectiveToyType}`;
        }),
      ),
    ];

    const peersByProduct = new Map<string, PeerPriceCandidateRow[]>();
    const peersByBucket = new Map<string, PeerPriceCandidateRow[]>();

    const readCachedPeers = (key: string): PeerPriceCandidateRow[] | undefined => {
      if (cacheTtlMs <= 0) return undefined;
      const entry = this.peerBucketCache.get(key);
      if (!entry) return undefined;
      if (entry.expiresAtMs <= nowMs) {
        this.peerBucketCache.delete(key);
        return undefined;
      }
      return entry.rows;
    };
    const writeCachedPeers = (key: string, rows: PeerPriceCandidateRow[]) => {
      if (cacheTtlMs <= 0 || rows.length === 0) return;
      if (this.peerBucketCache.size >= MAX_PEER_STATS_CACHE_ENTRIES) {
        const oldestKey = this.peerBucketCache.keys().next().value;
        if (oldestKey !== undefined) this.peerBucketCache.delete(oldestKey);
      }
      this.peerBucketCache.set(key, { expiresAtMs: nowMs + cacheTtlMs, rows });
    };

    await Promise.all([
      ...productIds.map(async (productId) => {
        const cacheKey = `p:${productId}`;
        const cached = readCachedPeers(cacheKey);
        if (cached) {
          peersByProduct.set(productId, cached);
          return;
        }
        const peers = (await this.prisma.item.findMany({
          where: {
            ...publicFillerItemWhere(),
            productId,
          },
          select: {
            id: true,
            productId: true,
            titleRaw: true,
            normalizedTitle: true,
            conditionGrade: true,
            categoryToyType: true,
            priceCurrent: true,
          },
          take: 100,
          orderBy: { detectedAt: "desc" },
        })) as PeerPriceCandidateRow[];
        peersByProduct.set(productId, peers);
        writeCachedPeers(cacheKey, peers);
      }),
      ...bucketKeys.map(async (bucket) => {
        const cacheKey = `b:${bucket}`;
        const cached = readCachedPeers(cacheKey);
        if (cached) {
          peersByBucket.set(bucket, cached);
          return;
        }
        const [categoryIp, categoryToyType] = bucket.split(":") as [
          CategoryIp,
          ToyType,
        ];
        const peers = (await this.prisma.item.findMany({
          where: {
            ...publicFillerItemWhere(),
            categoryIp,
            ...(categoryToyType !== ToyType.unknown
              ? { categoryToyType }
              : {}),
          },
          select: {
            id: true,
            productId: true,
            titleRaw: true,
            normalizedTitle: true,
            conditionGrade: true,
            categoryToyType: true,
            priceCurrent: true,
          },
          take: 250,
          orderBy: { detectedAt: "desc" },
        })) as PeerPriceCandidateRow[];
        peersByBucket.set(bucket, peers);
        writeCachedPeers(cacheKey, peers);
      }),
    ]);

    const stats = new Map<string, PeerPriceSummary | null>();
    for (const item of items) {
      const effectiveToyType =
        item.categoryToyType !== ToyType.unknown
          ? item.categoryToyType
          : (classifyText(item.titleRaw).categoryToyType as ToyType);
      const bucketKey = `${item.categoryIp}:${effectiveToyType}`;
      const combinedPeers = [
        ...(item.productId ? (peersByProduct.get(item.productId) ?? []) : []),
        ...(peersByBucket.get(bucketKey) ?? []),
      ];
      stats.set(
        item.id,
        selectNarrowPeerPrices(
          { ...item, categoryToyType: effectiveToyType },
          combinedPeers,
        ),
      );
    }
    return stats;
  }

  private async fetchEnrichmentCandidates(
    mode: "backfill" | "deep_analysis",
    cfg: FillerConfig,
    takeLimit: number,
    now: Date,
  ): Promise<{
    rows: PublicFillerItemRow[];
    peerStats: Map<string, PeerPriceSummary | null>;
  }> {
    const failureClassifierType = FILLER_FAILURE_CLASSIFIER_TYPES[mode];
    const cooldownCutoff = new Date(now.getTime() - cfg.failureCooldownMs);
    const activeIds = [...this.inFlightItemIdsByKind[mode]];
    const excludeInFlight: Prisma.ItemWhereInput =
      activeIds.length > 0 ? { id: { notIn: activeIds } } : {};
    const where: Prisma.ItemWhereInput =
      mode === "backfill"
        ? {
            ...backfillNeedsWorkWhere(),
            ...excludeInFlight,
            classifications: {
              none: { classifierType: FILLER_CLASSIFIER_TYPES.backfill },
            },
            NOT: {
              classifications: {
                some: {
                  classifierType: failureClassifierType,
                  createdAt: { gte: cooldownCutoff },
                },
              },
            },
          }
        : {
            ...publicFillerItemWhere(),
            ...excludeInFlight,
            classifications: {
              none: { classifierType: FILLER_CLASSIFIER_TYPES.deep_analysis },
            },
            NOT: {
              classifications: {
                some: {
                  classifierType: failureClassifierType,
                  createdAt: { gte: cooldownCutoff },
                },
              },
            },
          };

    const itemSelect = {
      id: true,
      productId: true,
      titleRaw: true,
      descriptionRaw: true,
      conditionRaw: true,
      priceCurrent: true,
      shippingFee: true,
      priceTotalEst: true,
      quantityEst: true,
      listingType: true,
      categoryIp: true,
      categoryToyType: true,
      manufacturer: true,
      conditionGrade: true,
      confidence: true,
      needsReview: true,
      normalizedTitle: true,
      titleZh: true,
      descriptionZh: true,
      conditionZh: true,
      shippingZh: true,
      translationStatus: true,
      detailsZh: true,
      extractionEvidence: true,
      source: { select: { key: true, displayName: true } },
    } as const;

    const primaryItems = (await this.prisma.item.findMany({
      where,
      select: itemSelect,
      orderBy: [{ detectedAt: "desc" }, { id: "asc" }],
      take: takeLimit,
    })) as PublicFillerItemRow[];

    let items = primaryItems;
    // R6: Once primary backfill has no new items, recover any previously-marked
    // public items whose titleZh is still null or empty (e.g. legacy backfill rows
    // where titleZh wasn't populated). Items with only deep_analysis already appear
    // in primaryItems above because they lack ai_backfill_enrichment.
    if (mode === "backfill" && primaryItems.length === 0) {
      const recoveryItems = (await this.prisma.item.findMany({
        where: {
          ...publicFillerItemWhere(),
          ...excludeInFlight,
          ...missingTitleZhWhere(),
          classifications: {
            some: { classifierType: FILLER_CLASSIFIER_TYPES.backfill },
          },
          NOT: {
            classifications: {
              some: {
                classifierType: failureClassifierType,
                createdAt: { gte: cooldownCutoff },
              },
            },
          },
        },
        select: itemSelect,
        orderBy: [{ detectedAt: "desc" }, { id: "asc" }],
        take: takeLimit,
      })) as PublicFillerItemRow[];
      const extra = recoveryItems.filter(
        (row) =>
          row &&
          typeof row.id === "string" &&
          Boolean(row.source?.key) &&
          !row.titleZh?.trim(),
      );
      if (extra.length > 0) {
        items = extra;
      }
    }

    if (items.length === 0) {
      return { rows: [], peerStats: new Map() };
    }
    const peerStats = await this.peerStatsByItemId(
      items,
      cfg.peerStatsCacheTtlMs,
      now.getTime(),
    );
    return { rows: items, peerStats };
  }

  private consumePrefetchedEnrichment(
    mode: "backfill" | "deep_analysis",
    cfg: FillerConfig,
    nowMs: number,
  ): {
    rows: PublicFillerItemRow[];
    peerStats: Map<string, PeerPriceSummary | null>;
  } | null {
    if (!cfg.prefetchEnabled) return null;
    const cached = this.prefetchedByKind[mode];
    if (!cached) return null;
    delete this.prefetchedByKind[mode];
    if (nowMs - cached.fetchedAtMs > cfg.prefetchTtlMs) return null;
    const inFlight = this.inFlightItemIdsByKind[mode];
    const freshRows = cached.rows.filter((row) => !inFlight.has(row.id));
    if (freshRows.length === 0) return null;
    return { rows: freshRows, peerStats: cached.peerStats };
  }

  private triggerEnrichmentPrefetch(
    nextMode: "backfill" | "deep_analysis",
    cfg: FillerConfig,
    maxBatches: number,
    now: Date,
  ): void {
    if (!cfg.prefetchEnabled || !cfg.switches[nextMode]) return;
    if (this.prefetchedByKind[nextMode] || this.prefetchInFlight.has(nextMode)) {
      return;
    }
    const configuredBatchSize =
      nextMode === "backfill"
        ? cfg.backfillBatchSize
        : cfg.deepAnalysisBatchSize;
    const batchSize = this.effectiveBatchSizeFor(
      nextMode,
      configuredBatchSize,
      now.getTime(),
    );
    const takeLimit = batchSize * maxBatches;
    const fetchLimit =
      cfg.sizeBucketingEnabled && maxBatches >= 2
        ? Math.min(
            200,
            Math.max(
              takeLimit,
              Math.ceil(
                Math.max(batchSize, cfg.shortBatchMax) * maxBatches * 1.25,
              ),
            ),
          )
        : takeLimit;
    this.prefetchInFlight.add(nextMode);
    void this.fetchEnrichmentCandidates(nextMode, cfg, fetchLimit, now)
      .then((fetched) => {
        if (fetched.rows.length > 0) {
          this.prefetchedByKind[nextMode] = {
            fetchedAtMs: now.getTime(),
            rows: fetched.rows,
            peerStats: fetched.peerStats,
          };
        }
      })
      .catch(() => undefined)
      .finally(() => {
        this.prefetchInFlight.delete(nextMode);
      });
  }

  private async runBackfillOrDeepAnalysis(
    mode: "backfill" | "deep_analysis",
    cfg: FillerConfig,
    quotaState: GatewayQuotaState,
    maxBatches: number,
    batchConcurrency: number,
    shouldContinue?: () => boolean,
    now = new Date(),
    currentNow: () => Date = () => now,
    canStartNewBatch?: (dispatchedCount: number) => boolean,
  ): Promise<FillerRunResult> {
    const configuredBatchSize =
      mode === "backfill" ? cfg.backfillBatchSize : cfg.deepAnalysisBatchSize;
    const batchSize = this.effectiveBatchSizeFor(
      mode,
      configuredBatchSize,
      now.getTime(),
    );
    const takeLimit = batchSize * maxBatches;
    const fetchLimit =
      cfg.sizeBucketingEnabled && maxBatches >= 2
        ? Math.min(
            200,
            Math.max(
              takeLimit,
              Math.ceil(
                Math.max(batchSize, cfg.shortBatchMax) * maxBatches * 1.25,
              ),
            ),
          )
        : takeLimit;
    const failureClassifierType = FILLER_FAILURE_CLASSIFIER_TYPES[mode];

    const fetchStartedAt = Date.now();
    const prefetched = this.consumePrefetchedEnrichment(
      mode,
      cfg,
      currentNow().getTime(),
    );
    let prefetchHit = false;
    let items: PublicFillerItemRow[];
    let peerStats: Map<string, PeerPriceSummary | null>;
    if (prefetched) {
      prefetchHit = true;
      items = prefetched.rows.slice(0, fetchLimit);
      peerStats = prefetched.peerStats;
    } else {
      const fetched = await this.fetchEnrichmentCandidates(
        mode,
        cfg,
        fetchLimit,
        now,
      );
      items = fetched.rows;
      peerStats = fetched.peerStats;
    }
    const candidateFetchMs = Date.now() - fetchStartedAt;

    if (items.length === 0) {
      return {
        kind: mode,
        quotaState,
        processed: 0,
        failed: 0,
        splits: 0,
        requests: 0,
        interrupted: false,
      };
    }

    const reservedIds = this.reserveInFlightItems(
      mode,
      items.map((item) => item.id),
    );
    const reservedSet = new Set(reservedIds);
    items = items.filter((item) => reservedSet.has(item.id));
    if (items.length === 0) {
      return {
        kind: mode,
        quotaState,
        processed: 0,
        failed: 0,
        splits: 0,
        requests: 0,
        interrupted: false,
      };
    }

    this.recordTimingEvent({
      atMs: currentNow().getTime(),
      kind: mode,
      candidateFetchMs,
      prefetchHit,
    });

    try {
      const extractionCfg = productExtractionConfigFromEnv();
      const batcherCfg = unifiedBatcherConfigFromEnv();
      const promptPayloads = items.map((item) => {
        const rawDescLen = item.descriptionRaw?.length ?? 0;
        const prunedDescription = item.descriptionRaw
          ? pruneDetailTextForBatch(item.descriptionRaw, cfg.descMaxChars)
          : null;
        const structured = extractionCfg.enabled
          ? extractStructuredProductFacts({
              id: item.id,
              titleRaw: item.titleRaw,
              descriptionRaw: item.descriptionRaw,
              conditionRaw: item.conditionRaw,
              shippingFee: item.shippingFee,
              sourceKey: item.source.key,
            })
          : null;
        const redactedDesc = redactPublicListingText(prunedDescription?.text);
        const redactedCondition = redactPublicListingText(
          item.conditionRaw?.slice(0, 140),
        );
        const knownCls: Record<string, unknown> = {};
        if (item.categoryIp !== CategoryIp.unknown)
          knownCls.categoryIp = item.categoryIp;
        if (item.categoryToyType !== ToyType.unknown)
          knownCls.categoryToyType = item.categoryToyType;
        if (item.manufacturer !== Manufacturer.unknown)
          knownCls.manufacturer = item.manufacturer;
        if (item.conditionGrade !== ConditionGrade.unknown)
          knownCls.conditionGrade = item.conditionGrade;
        const peer = peerStats.get(item.id) ?? null;
        const compactPeer = peer
          ? {
              count: peer.count,
              minJpy: peer.minJpy,
              p25Jpy: peer.p25Jpy,
              medianJpy: peer.medianJpy,
              p75Jpy: peer.p75Jpy,
              maxJpy: peer.maxJpy,
              ...(peer.bucketScope ? { bucketScope: peer.bucketScope } : {}),
            }
          : null;
        const compactFacts = structured
          ? {
              ...(structured.version.productLine !== "unknown"
                ? { versionLine: structured.version.productLine }
                : {}),
              ...(structured.version.releaseEdition !== "unknown"
                ? { releaseEdition: structured.version.releaseEdition }
                : {}),
              ...(structured.lot.saleStructure !== "unknown"
                ? { saleStructure: structured.lot.saleStructure }
                : {}),
              ...(structured.mainBody.status !== "unknown"
                ? { mainBodyStatus: structured.mainBody.status }
                : {}),
              ...(structured.functionality.status !== "unknown"
                ? { functionalityStatus: structured.functionality.status }
                : {}),
              riskFlags: structured.riskFlags,
            }
          : null;

        const payload = {
          itemId: item.id,
          titleRaw: redactPublicListingText(item.titleRaw) ?? item.titleRaw,
          ...(redactedDesc ? { descriptionRaw: redactedDesc } : {}),
          ...(prunedDescription?.incompleteRiskEvidence
            ? { descriptionIncompleteRiskEvidence: true }
            : {}),
          ...(redactedCondition ? { conditionRaw: redactedCondition } : {}),
          priceCurrentJpy: item.priceCurrent,
          ...(item.shippingFee != null
            ? { shippingFeeJpy: item.shippingFee }
            : {}),
          priceTotalEstJpy: item.priceTotalEst,
          ...(item.quantityEst != null ? { quantityEst: item.quantityEst } : {}),
          listingType: item.listingType,
          platform: item.source.displayName,
          ...(Object.keys(knownCls).length > 0
            ? { currentClassification: knownCls }
            : {}),
          ...(compactFacts ? { deterministicFacts: compactFacts } : {}),
          ...(compactPeer ? { peerPriceStatsJpy: compactPeer } : {}),
        };
        const serializedChars = JSON.stringify(payload).length;
        return {
          item,
          rawDescLen,
          prunedDescLen: redactedDesc?.length ?? 0,
          prunedDescription,
          structured,
          payload,
          serializedChars,
        };
      });

      const unifiedPlan = planUnifiedBatches(
        promptPayloads.map((entry) => ({
          id: entry.item.id,
          text: `${entry.item.titleRaw}\n${entry.prunedDescription?.text ?? ""}`,
          payload: entry,
          priorityHint: "background",
          // Keep stock filler packed across marketplaces (each item payload still
          // carries platform) instead of fragmenting into 20+ tiny per-source batches.
          sourceKey: "stock",
        })),
        {
          task: "enrichment",
          backlogBatchSizeOverride: batchSize,
          maxBatchChars: cfg.batchCharBudget,
          config: batcherCfg,
        },
      );

      type PlannedFillerBatch = {
        groupKey: string;
        deadlineBucket: "immediate" | "fresh_micro" | "backlog";
        language: "ja" | "zh" | "en" | "mixed";
        lengthTier: EnrichmentSizeBucket;
        riskTier: "high" | "normal";
        targetCap: number;
        baseCap: number;
        entries: typeof promptPayloads;
      };

      const rawBatches: PlannedFillerBatch[] = [];
      if (batcherCfg.enabled && !batcherCfg.shadowMode) {
        if (cfg.sizeBucketingEnabled) {
          // R10/R11: Bucket items by true raw/pruned size x riskTier so long-description
          // and high-risk items pack into timeout-safe batches with independent adaptive
          // caps while short(<=20) and medium(<=14) maximize tok/req with minimal splits.
          const bucketed = new Map<
            string,
            {
              sizeBucket: EnrichmentSizeBucket;
              riskTier: "high" | "normal";
              entries: typeof promptPayloads;
            }
          >();
          for (const planned of unifiedPlan.batches) {
            for (const plannedItem of planned.items) {
              const entry = plannedItem.payload;
              const sizeBucket = classifyEnrichmentSizeBucket({
                rawDescLen: entry.rawDescLen,
                prunedDescLen: entry.prunedDescLen,
                isolatedUltraLong: planned.isolatedUltraLong,
              });
              const key = `${sizeBucket}:${planned.riskTier}`;
              const bucket = bucketed.get(key) ?? {
                sizeBucket,
                riskTier: planned.riskTier,
                entries: [],
              };
              bucket.entries.push(entry);
              bucketed.set(key, bucket);
            }
          }
          const bucketOrder: EnrichmentSizeBucket[] = [
            "short",
            "medium",
            "long",
            "ultra_long",
          ];
          const sortedBuckets = [...bucketed.values()].sort((a, b) => {
            const tierDiff =
              bucketOrder.indexOf(a.sizeBucket) -
              bucketOrder.indexOf(b.sizeBucket);
            if (tierDiff !== 0) return tierDiff;
            return a.riskTier === b.riskTier
              ? 0
              : a.riskTier === "normal"
                ? -1
                : 1;
          });
          const planNowMs = currentNow().getTime();
          for (const group of sortedBuckets) {
            const baseCap = bucketMaxItemsForEnrichment({
              sizeBucket: group.sizeBucket,
              riskTier: group.riskTier,
              effectiveBatchSize: batchSize,
              configuredBatchSize,
              cfg,
            });
            const adaptiveBucketCap = this.effectiveBucketCapFor(
              mode,
              group.sizeBucket,
              group.riskTier,
              planNowMs,
            );
            const maxItems = bucketMaxItemsForEnrichment({
              sizeBucket: group.sizeBucket,
              riskTier: group.riskTier,
              effectiveBatchSize: batchSize,
              configuredBatchSize,
              adaptiveBucketCap,
              cfg,
            });
            const weightPerItem = estimateEnrichmentOutputWeight(
              group.sizeBucket,
              group.riskTier,
              cfg.outputRichness,
            );
            for (const packed of packEntriesByDualBudget(
              group.entries,
              (entry) => ({
                chars: entry.serializedChars,
                weight: weightPerItem,
              }),
              {
                maxItems,
                maxChars: cfg.batchCharBudget,
                maxWeight: cfg.batchOutputWeightBudget,
              },
            )) {
              rawBatches.push({
                groupKey: `enrichment:backlog:mixed:${group.sizeBucket}:${group.riskTier}:stock`,
                deadlineBucket: "backlog",
                language: "mixed",
                lengthTier: group.sizeBucket,
                riskTier: group.riskTier,
                targetCap: maxItems,
                baseCap,
                entries: packed,
              });
            }
          }
        } else {
          const highRiskEntries: typeof promptPayloads = [];
          const normalEntries: typeof promptPayloads = [];
          for (const planned of unifiedPlan.batches) {
            const entries = planned.items.map((item) => item.payload);
            if (planned.isolatedUltraLong) {
              rawBatches.push({
                groupKey: planned.groupKey,
                deadlineBucket: planned.deadlineBucket,
                language: planned.language,
                lengthTier: planned.lengthTier,
                riskTier: planned.riskTier,
                targetCap: entries.length,
                baseCap: entries.length,
                entries,
              });
            } else if (planned.riskTier === "high") {
              highRiskEntries.push(...entries);
            } else {
              normalEntries.push(...entries);
            }
          }
          if (highRiskEntries.length > 0) {
            const highCap = Math.min(batchSize, 12);
            for (const packed of packBatchesByBudget(
              highRiskEntries,
              (entry) => entry.serializedChars,
              {
                maxItems: highCap,
                maxChars: cfg.batchCharBudget,
              },
            )) {
              rawBatches.push({
                groupKey: "enrichment:backlog:mixed:medium:high:stock",
                deadlineBucket: "backlog",
                language: "mixed",
                lengthTier: "medium",
                riskTier: "high",
                targetCap: highCap,
                baseCap: highCap,
                entries: packed,
              });
            }
          }
          if (normalEntries.length > 0) {
            for (const packed of packBatchesByBudget(
              normalEntries,
              (entry) => entry.serializedChars,
              {
                maxItems: batchSize,
                maxChars: cfg.batchCharBudget,
              },
            )) {
              rawBatches.push({
                groupKey: "enrichment:backlog:mixed:medium:normal:stock",
                deadlineBucket: "backlog",
                language: "mixed",
                lengthTier: "medium",
                riskTier: "normal",
                targetCap: batchSize,
                baseCap: batchSize,
                entries: packed,
              });
            }
          }
        }
      } else {
        for (const entries of packBatchesByBudget(
          promptPayloads,
          (entry) => entry.serializedChars,
          { maxItems: batchSize, maxChars: cfg.batchCharBudget },
        )) {
          rawBatches.push({
            groupKey: "enrichment:legacy:mixed:medium:normal:any",
            deadlineBucket: "backlog",
            language: "mixed",
            lengthTier: "medium",
            riskTier: "normal",
            targetCap: batchSize,
            baseCap: batchSize,
            entries,
          });
        }
      }

      // R11: When bucketing produces more than maxBatches, pick the fullest
      // batches (avoiding 1-4 item tail scraps that depress avgTokReq) and
      // immediately release unpicked items so concurrent cycles claim them.
      const tierPriority: Record<EnrichmentSizeBucket, number> = {
        short: 0,
        medium: 1,
        long: 2,
        ultra_long: 3,
      };
      const selectedBatches =
        rawBatches.length <= maxBatches
          ? rawBatches
          : [...rawBatches]
              .sort((left, right) => {
                const leftRatio =
                  left.entries.length / Math.max(1, left.targetCap);
                const rightRatio =
                  right.entries.length / Math.max(1, right.targetCap);
                const leftFull = leftRatio >= 0.75 ? 1 : 0;
                const rightFull = rightRatio >= 0.75 ? 1 : 0;
                if (leftFull !== rightFull) return rightFull - leftFull;
                if (Math.abs(rightRatio - leftRatio) > 0.05) {
                  return rightRatio - leftRatio;
                }
                if (right.entries.length !== left.entries.length) {
                  return right.entries.length - left.entries.length;
                }
                return (
                  tierPriority[left.lengthTier] -
                  tierPriority[right.lengthTier]
                );
              })
              .slice(0, maxBatches);

      if (rawBatches.length > maxBatches) {
        const selectedIds = new Set(
          selectedBatches.flatMap((b) => b.entries.map((e) => e.item.id)),
        );
        const unselectedIds = reservedIds.filter((id) => !selectedIds.has(id));
        if (unselectedIds.length > 0) {
          this.releaseInFlightItems(mode, unselectedIds);
        }
      }

      // Dispatch lighter/smaller selected batches first so fast completions bank
      // settled tokens early before heavier long/high-risk batches.
      const batches = [...selectedBatches].sort((left, right) => {
        const tierDiff =
          tierPriority[left.lengthTier] - tierPriority[right.lengthTier];
        if (tierDiff !== 0) return tierDiff;
        return left.entries.length - right.entries.length;
      });

      // R10: Overlap DB prefetch for the complementary enrichment workload while
      // current batches are in-flight on MegaSeek (only when multi-batch cycle).
      if (batches.length >= 2) {
        const nextEnrichMode =
          mode === "backfill" ? "deep_analysis" : "backfill";
        this.triggerEnrichmentPrefetch(nextEnrichMode, cfg, maxBatches, now);
      }

      const recorder = new BatchTelemetryRecorder();
      const persistedIds = new Set<string>();
      let processed = 0;
      let failed = 0;
      let splits = 0;
      let requests = 0;
      let dispatchedTopLevelBatches = 0;
      let interrupted = false;

      const batchShouldContinue = () =>
        !interrupted && (shouldContinue ? shouldContinue() : true);

      await runWithConcurrency(
        batches,
        batchConcurrency,
        async (batch) => {
          if (!batchShouldContinue()) {
            interrupted = true;
            return;
          }
          if (
            canStartNewBatch &&
            !canStartNewBatch(dispatchedTopLevelBatches)
          ) {
            interrupted = true;
            return;
          }
          const releaseDispatch = await this.acquireFillerDispatchSlot(
            batchConcurrency,
            batchShouldContinue,
          );
          if (!releaseDispatch) {
            interrupted = true;
            return;
          }
          dispatchedTopLevelBatches += 1;
          const startedAt = Date.now();
          let llmMsSum = 0;
          let persistMsSum = 0;
          const droppedInBatch = new Map<string, string>();
          let outcome:
            | Awaited<
                ReturnType<
                  typeof executeSplittableBatch<
                    (typeof promptPayloads)[number],
                    BatchEnrichmentEntry
                  >
                >
              >
            | undefined;
          let batchHardInterrupted = false;
          let batchErrorRequests = 0;
          let batchRecordedAdaptiveTimeout = false;
          const batchSplitCauses: FillerSplitCause[] = [];
          const batchTimeoutMs = timeoutForEnrichmentBatch(
            batch.lengthTier,
            batch.riskTier,
            cfg,
          );
          const enrichmentSystemPrompt = buildEnrichmentSystemPrompt(
            cfg.outputRichness,
          );

          try {
            try {
              outcome = await executeSplittableBatch(
                batch.entries,
                async (slice) => {
                  const pendingSlice = slice.filter(
                    (entry) => !persistedIds.has(entry.item.id),
                  );
                  if (pendingSlice.length === 0) return [];
                  const expectedIds = pendingSlice.map(
                    (entry) => entry.item.id,
                  );
                  const operation =
                    mode === "backfill"
                      ? "automatic_classification"
                      : "procurement_filter";
                  const userContent = JSON.stringify({
                    mode,
                    items: pendingSlice.map((entry) => entry.payload),
                  });
                  const outputBudget = estimateBatchOutputBudget({
                    task: "enrichment",
                    itemCount: pendingSlice.length,
                    totalInputChars: userContent.length,
                    riskTier: batch.riskTier,
                    sizeBucket: batch.lengthTier,
                  });
                  const llmStart = Date.now();
                  const execution = await this.productAi.execute<{
                    items?: unknown;
                  }>(operation, {
                    responseSchema: batchItemEnrichmentSchema(expectedIds),
                    dataClass: "public_market",
                    costPolicy: "free_only",
                    priority: "background",
                    maxTokens: outputBudget,
                    timeoutMs: batchTimeoutMs,
                    messages: [
                      {
                        role: "system",
                        content: enrichmentSystemPrompt,
                      },
                      {
                        role: "user",
                        content: userContent,
                      },
                    ],
                  });
                  llmMsSum += Date.now() - llmStart;

                  const rawItems = Array.isArray(execution.data.items)
                    ? (execution.data.items as BatchEnrichmentEntry[])
                    : [];
                  const byId = new Map(
                    rawItems.map((entry) => [entry.itemId, entry]),
                  );
                  const persisted: BatchEnrichmentEntry[] = [];
                  const persistStart = Date.now();
                  for (const { item } of pendingSlice) {
                    if (persistedIds.has(item.id)) continue;
                    const enriched = byId.get(item.id);
                    if (!enriched) {
                      droppedInBatch.set(item.id, "missing_or_dropped_by_salvage");
                      continue;
                    }
                    // Isolate per-item DB persistence so one failing transaction
                    // never aborts sibling items in the same paid AI batch.
                    try {
                      await this.persistItemEnrichment(
                        item,
                        enriched,
                        execution.model,
                        mode,
                        now,
                      );
                      persistedIds.add(item.id);
                      droppedInBatch.delete(item.id);
                      persisted.push(enriched);
                    } catch (persistError) {
                      const detail = extractGatewayErrorDetails(persistError);
                      const persistCode = detail.code.startsWith("PERSIST_")
                        ? detail.code
                        : `PERSIST_${detail.code}`;
                      droppedInBatch.set(
                        item.id,
                        `${persistCode}: ${detail.reason}`,
                      );
                      this.recordCategoryError(
                        mode,
                        persistCode,
                        `persist item failed: ${detail.reason}`,
                        currentNow(),
                      );
                      this.logger.warn(
                        `Per-item persistence failed in ${mode} for item ${item.id} (${persistCode}): ${sanitizeFillerErrorReason(detail.reason)}`,
                      );
                    }
                  }
                  persistMsSum += Date.now() - persistStart;
                  return persisted;
                },
                {
                  minBatchSize: 1,
                  allowPartialResults: true,
                  smallBatchFirst: true,
                  shouldContinue: batchShouldContinue,
                  onSplit: (slice, splitError) => {
                    const detail = extractGatewayErrorDetails(splitError);
                    const splitNow = currentNow();
                    const splitCause = classifySplitCause(detail);
                    batchSplitCauses.push(splitCause);
                    // Actual upstream model TIMEOUT or output truncation shrinks
                    // adaptive batch size (never queue-wait GATEWAY_DEADLINE false
                    // positives), and at most once per batch so recursive splits
                    // never cascade-collapse batch size.
                    const shrinkCause = classifyAdaptiveShrinkCause(detail);
                    if (!batchRecordedAdaptiveTimeout && shrinkCause) {
                      batchRecordedAdaptiveTimeout = true;
                      if (cfg.sizeBucketingEnabled) {
                        this.recordBucketTimeoutShrink(
                          mode,
                          batch.lengthTier,
                          batch.riskTier,
                          slice.length,
                          batch.baseCap,
                          cfg,
                          splitNow.getTime(),
                          shrinkCause,
                        );
                      }
                      // Only shrink the global mode batch size when size bucketing
                      // is off OR a standard (short/medium normal) batch within the
                      // configured tier splits — never let a long/high-risk split or
                      // an upsized short(>14) probe collapse sibling buckets to 10.
                      const shouldShrinkGlobalMode =
                        !cfg.sizeBucketingEnabled ||
                        (batch.riskTier === "normal" &&
                          (batch.lengthTier === "short" ||
                            batch.lengthTier === "medium") &&
                          slice.length <= configuredBatchSize);
                      if (shouldShrinkGlobalMode) {
                        this.recordBatchTimeoutShrink(
                          mode,
                          slice.length,
                          configuredBatchSize,
                          cfg,
                          splitNow.getTime(),
                          shrinkCause,
                        );
                      }
                    }
                    this.recordCategoryError(
                      mode,
                      detail.code,
                      `split(${slice.length},${batch.lengthTier}:${batch.riskTier}): ${detail.reason}`,
                      splitNow,
                    );
                    this.logger.warn(
                      `Splitting ${mode} ${batch.lengthTier}:${batch.riskTier} batch of ${slice.length} items after ${detail.code}: ${sanitizeFillerErrorReason(detail.reason)}`,
                    );
                  },
                },
              );
            } catch (batchError) {
              const code = extractGatewayErrorCode(batchError);
              if (code === "AI_BACKGROUND_QUOTA_STOPPED") {
                throw batchError;
              }
              const detail = extractGatewayErrorDetails(batchError);
              this.recordCategoryError(
                mode,
                detail.code,
                detail.reason,
                currentNow(),
              );
              this.logger.warn(
                `${mode} batch interrupted by ${detail.code}: ${sanitizeFillerErrorReason(detail.reason)}`,
              );
              batchHardInterrupted = true;
              interrupted = true;
              batchErrorRequests = 1;
            }
          } finally {
            releaseDispatch();
          }

          if (outcome) {
            for (const failedEntry of outcome.failedItems) {
              const failedItemId = failedEntry.item.item.id;
              const detail = extractGatewayErrorDetails(failedEntry.error);
              if (!persistedIds.has(failedItemId)) {
                droppedInBatch.set(
                  failedItemId,
                  `${detail.code}: ${detail.reason}`,
                );
              }
            }
            if (outcome.failedItems.length > 0) {
              const sampleErr = extractGatewayErrorDetails(
                outcome.failedItems[0]!.error,
              );
              this.recordCategoryError(
                mode,
                sampleErr.code,
                `leaf_failed(${outcome.failedItems.length}): ${sampleErr.reason}`,
                currentNow(),
              );
            }
            for (const [failedItemId, reason] of droppedInBatch.entries()) {
              if (persistedIds.has(failedItemId)) continue;
              // R7: Pure transient timeout/deadline failures should not quarantine
              // a valid item for 6 hours; adaptive batch shrink handles retry next cycle.
              if (
                /^(?:AI_GATEWAY_DEADLINE_EXCEEDED|AI_GATEWAY_UNAVAILABLE:TIMEOUT|TIMEOUT|GATEWAY_DEADLINE)\b/i.test(
                  reason,
                )
              ) {
                continue;
              }
              await this.recordFailedAttemptMarker(
                failedItemId,
                failureClassifierType,
                reason,
                now,
              );
            }
          }

          const batchProcessed = outcome?.results.length ?? 0;
          const batchFailedCount = droppedInBatch.size;
          const batchSplits = outcome?.splits ?? 0;
          const batchRequests = (outcome?.requests ?? 0) + batchErrorRequests;
          processed += batchProcessed;
          failed += batchFailedCount;
          splits += batchSplits;
          requests += batchRequests;

          const doneNow = currentNow();
          this.recordTimingEvent({
            atMs: doneNow.getTime(),
            kind: mode,
            llmBatchMs: llmMsSum || Date.now() - startedAt,
            persistMs: persistMsSum,
            splits: batchSplits,
            requests: batchRequests,
            sizeBucket: batch.lengthTier,
            riskTier: batch.riskTier,
            batchItems: batch.entries.length,
            splitCauses: batchSplitCauses,
            isBatchCompletion: true,
          });

          if (
            batchSplits === 0 &&
            batchFailedCount === 0 &&
            batchProcessed > 0
          ) {
            if (cfg.sizeBucketingEnabled) {
              this.recordCleanBucketSuccess(
                mode,
                batch.lengthTier,
                batch.riskTier,
                batch.baseCap,
                doneNow.getTime(),
              );
            }
            this.recordCleanBatchSuccess(
              mode,
              configuredBatchSize,
              cfg,
              doneNow.getTime(),
            );
          }

          // Record per-batch stats immediately (never wait until cycle end).
          if (
            batchProcessed > 0 ||
            batchFailedCount > 0 ||
            batchSplits > 0 ||
            batchRequests > 0
          ) {
            this.recordCategoryRunStats(
              mode,
              {
                processed: batchProcessed,
                failed: batchFailedCount,
                splits: batchSplits,
                requests: batchRequests,
              },
              doneNow,
            );
          }

          recorder.record({
            groupKey: batch.groupKey,
            task: "enrichment",
            deadlineBucket: batch.deadlineBucket,
            language: batch.language,
            lengthTier: batch.lengthTier,
            riskTier: batch.riskTier,
            plannedItems: batch.entries.length,
            sentItems: batch.entries.length,
            passedItems: batchProcessed,
            failedItems: batchFailedCount,
            retriedBadItems: 0,
            cacheHits: 0,
            truncatedItems: batch.entries.filter(
              (entry) => entry.prunedDescription?.truncated,
            ).length,
            durationMs: Date.now() - startedAt,
          });
          if (outcome?.interrupted || batchHardInterrupted) {
            interrupted = true;
          }
        },
        batchShouldContinue,
      );

      return {
        kind: mode,
        quotaState,
        processed,
        failed,
        splits,
        requests,
        interrupted,
        details: {
          batchTelemetry: recorder.snapshot(),
          prefetchHit,
          candidateFetchMs,
        },
      };
    } finally {
      this.releaseInFlightItems(mode, reservedIds);
    }
  }

  private async persistItemEnrichment(
    item: PublicFillerItemRow,
    enriched: BatchEnrichmentEntry,
    modelVersion: string,
    mode: "backfill" | "deep_analysis",
    now: Date,
  ) {
    const existingTitleZh = item.titleZh?.trim() || null;
    const enrichedTitleZh = enriched.titleZh?.trim() || null;
    const resolvedTitleZh = existingTitleZh || enrichedTitleZh;
    const deterministic = classifyText(
      item.titleRaw,
      item.descriptionRaw ?? "",
      item.conditionRaw ?? "",
    );
    const resolvedCategoryToyType =
      enriched.categoryToyType !== ToyType.unknown
        ? enriched.categoryToyType
        : (deterministic.categoryToyType as ToyType);
    const resolvedCategoryIp =
      enriched.categoryIp !== CategoryIp.unknown
        ? enriched.categoryIp
        : (deterministic.categoryIp as CategoryIp);
    const resolvedManufacturer =
      enriched.manufacturer !== Manufacturer.unknown
        ? enriched.manufacturer
        : (deterministic.manufacturer as Manufacturer);

    const canUpgradeClassification =
      enriched.confidence >= 0.75 || item.confidence < 0.7;
    const proposedFields: Record<string, unknown> = {
      ...(resolvedTitleZh ? { titleZh: resolvedTitleZh } : {}),
      descriptionZh:
        item.descriptionZh ?? enriched.descriptionZh ?? item.descriptionRaw,
      conditionZh:
        item.conditionZh ?? enriched.conditionZh ?? item.conditionRaw,
      shippingZh: item.shippingZh ?? enriched.shippingZh,
      normalizedTitle: item.normalizedTitle?.trim() || enriched.normalizedTitle,
      detailsZh: mergeDeepAnalysisDetailsZh(item.detailsZh, enriched),
    };

    if (canUpgradeClassification) {
      if (
        item.categoryIp === CategoryIp.unknown &&
        resolvedCategoryIp !== CategoryIp.unknown
      )
        proposedFields.categoryIp = resolvedCategoryIp;
      if (
        item.categoryToyType === ToyType.unknown &&
        resolvedCategoryToyType !== ToyType.unknown
      )
        proposedFields.categoryToyType = resolvedCategoryToyType;
      if (
        item.manufacturer === Manufacturer.unknown &&
        resolvedManufacturer !== Manufacturer.unknown
      )
        proposedFields.manufacturer = resolvedManufacturer;
      if (
        item.conditionGrade === ConditionGrade.unknown &&
        enriched.conditionGrade !== ConditionGrade.unknown
      )
        proposedFields.conditionGrade = enriched.conditionGrade;
      if (item.quantityEst == null && enriched.quantityEst != null)
        proposedFields.quantityEst = enriched.quantityEst;
    } else if (
      item.categoryToyType === ToyType.unknown &&
      deterministic.categoryToyType !== ToyType.unknown
    ) {
      // Deterministic S.H.Figuarts / CSM / Shokugan / Sofubi rule upgrade always applies
      // when DB still has categoryToyType=unknown, regardless of LLM confidence.
      proposedFields.categoryToyType = deterministic.categoryToyType as ToyType;
    }

    const versioningState = readItemVersioningState(item.extractionEvidence);
    const taskKind = mode === "backfill" ? "backfill" : "deep_analysis";
    const inputDigest = computeTaskInputDigest(taskKind, {
      titleRaw: item.titleRaw,
      descriptionRaw: item.descriptionRaw,
      conditionRaw: item.conditionRaw,
      sourceKey: item.source.key,
    });
    // R6: Use v2 contract key when titleZh is missing so previously-processed
    // items with empty titleZh are never blocked by an old idempotency record.
    const contractVersion = existingTitleZh
      ? "batch_item_enrichment@1"
      : "batch_item_enrichment@2";
    const idempotencyKey = buildTaskIdempotencyKey({
      subjectId: item.id,
      task: taskKind,
      inputDigest,
      snapshotVersion: versioningState.snapshotVersion,
      contractVersion,
    });

    const commit = commitVersionedAiResult(versioningState, {
      task: taskKind,
      attemptId: `${mode}:${item.id}:${now.getTime()}`,
      idempotencyKey,
      inputDigest,
      currentInputDigest: inputDigest,
      expectedSnapshotVersion: versioningState.snapshotVersion,
      contractVersion,
      modelVersion,
      currentItemValues: {
        titleZh: item.titleZh,
        descriptionZh: item.descriptionZh,
        conditionZh: item.conditionZh,
        shippingZh: item.shippingZh,
        categoryIp: item.categoryIp,
        categoryToyType: item.categoryToyType,
        manufacturer: item.manufacturer,
        conditionGrade: item.conditionGrade,
        quantityEst: item.quantityEst,
        normalizedTitle: item.normalizedTitle,
        detailsZh: item.detailsZh,
      },
      proposedFields,
      now,
    });

    const extractionCfg = productExtractionConfigFromEnv();
    const structuredExtraction = extractionCfg.enabled
      ? extractStructuredProductFacts({
          id: item.id,
          titleRaw: item.titleRaw,
          descriptionRaw: item.descriptionRaw,
          conditionRaw: item.conditionRaw,
          shippingFee: item.shippingFee,
          sourceKey: item.source.key,
        })
      : null;

    const nextExtractionEvidence = writeItemVersioningState(
      mergeJsonObject(item.extractionEvidence, {
        ...(structuredExtraction
          ? {
              structuredExtraction: {
                ...structuredExtraction,
                shadowOnly: extractionCfg.shadowMode,
              },
            }
          : {}),
        deepAnalysis: {
          version: 1,
          versionId: commit.versionId,
          status: commit.status,
          analyzedAt: now.toISOString(),
          model: modelVersion,
          sellingPointsZh: enriched.sellingPointsZh,
          jianlouRationaleZh: enriched.jianlouRationaleZh,
          priceComparisonZh: enriched.priceComparisonZh,
          conditionSummaryZh: enriched.conditionSummaryZh,
          confidence: enriched.confidence,
        },
      }),
      commit.nextState,
    ) as Prisma.InputJsonValue;

    const itemUpdate: Prisma.ItemUpdateInput = {
      ...(commit.itemPatch as Prisma.ItemUpdateInput),
      extractionEvidence: nextExtractionEvidence,
    };
    if (commit.appliedFields.includes("titleZh")) {
      itemUpdate.translationStatus = "completed";
      itemUpdate.translatedAt = now;
    }
    if (
      canUpgradeClassification &&
      commit.appliedFields.length > 0 &&
      enriched.confidence > item.confidence
    ) {
      itemUpdate.confidence = enriched.confidence;
      if (
        enriched.confidence >= 0.85 &&
        (!structuredExtraction ||
          extractionCfg.shadowMode ||
          !structuredExtraction.requiresManualReview)
      ) {
        itemUpdate.needsReview = false;
      }
    }
    if (
      structuredExtraction &&
      !extractionCfg.shadowMode &&
      structuredExtraction.requiresManualReview
    ) {
      itemUpdate.needsReview = true;
    }

    const classificationsToCreate: Prisma.ItemClassificationCreateManyInput[] = [
      {
        itemId: item.id,
        classifierType: FILLER_CLASSIFIER_TYPES.deep_analysis,
        modelVersion,
        result: {
          versionId: commit.versionId,
          status: commit.status,
          appliedFields: commit.appliedFields,
          skippedLockedFields: commit.skippedLockedFields,
          skippedDisabledFields: commit.skippedDisabledFields,
          sellingPointsZh: enriched.sellingPointsZh,
          jianlouRationaleZh: enriched.jianlouRationaleZh,
          priceComparisonZh: enriched.priceComparisonZh,
          conditionSummaryZh: enriched.conditionSummaryZh,
        } as Prisma.InputJsonValue,
        confidence: enriched.confidence,
        conflict: false,
      },
    ];
    if (mode === "backfill") {
      classificationsToCreate.push({
        itemId: item.id,
        classifierType: FILLER_CLASSIFIER_TYPES.backfill,
        modelVersion,
        result: {
          versionId: commit.versionId,
          status: commit.status,
          categoryIp: enriched.categoryIp,
          categoryToyType: enriched.categoryToyType,
          manufacturer: enriched.manufacturer,
          conditionGrade: enriched.conditionGrade,
          normalizedTitle: enriched.normalizedTitle,
        } as Prisma.InputJsonValue,
        confidence: enriched.confidence,
        conflict: false,
      });
    }

    await this.prisma.$transaction([
      this.prisma.item.update({
        where: { id: item.id },
        data: itemUpdate,
      }),
      ...classificationsToCreate.map((row) =>
        this.prisma.itemClassification.create({ data: row }),
      ),
    ]);
  }

  private async runDuplicateDetection(
    cfg: FillerConfig,
    quotaState: GatewayQuotaState,
    maxBatches: number,
    batchConcurrency: number,
    shouldContinue?: () => boolean,
    now = new Date(),
    currentNow: () => Date = () => now,
    canStartNewBatch?: (dispatchedCount: number) => boolean,
  ): Promise<FillerRunResult> {
    const fetchStartedAt = Date.now();
    const cooldownCutoff = new Date(now.getTime() - cfg.failureCooldownMs);
    const activeIds = [...this.inFlightItemIdsByKind.duplicate_detection];
    const candidates = (await this.prisma.item.findMany({
      where: {
        ...publicFillerItemWhere(),
        ...(activeIds.length > 0 ? { id: { notIn: activeIds } } : {}),
        classifications: {
          none: { classifierType: FILLER_CLASSIFIER_TYPES.duplicate_detection },
        },
        NOT: {
          classifications: {
            some: {
              classifierType:
                FILLER_FAILURE_CLASSIFIER_TYPES.duplicate_detection,
              createdAt: { gte: cooldownCutoff },
            },
          },
        },
      },
      select: {
        id: true,
        titleRaw: true,
        titleZh: true,
        normalizedTitle: true,
        descriptionRaw: true,
        priceCurrent: true,
        shippingFee: true,
        conditionGrade: true,
        categoryIp: true,
        categoryToyType: true,
        source: { select: { key: true, displayName: true } },
      },
      orderBy: [{ detectedAt: "desc" }, { id: "asc" }],
      take: Math.min(
        1_200,
        Math.max(400, cfg.duplicateGroupBatchSize * maxBatches * 10),
      ),
    })) as DuplicateCandidateItem[];

    if (candidates.length === 0) {
      return {
        kind: "duplicate_detection",
        quotaState,
        processed: 0,
        failed: 0,
        splits: 0,
        requests: 0,
        interrupted: false,
      };
    }

    const reservedIds = this.reserveInFlightItems(
      "duplicate_detection",
      candidates.map((c) => c.id),
    );
    const reservedSet = new Set(reservedIds);
    const filteredCandidates = candidates.filter((c) => reservedSet.has(c.id));
    if (filteredCandidates.length === 0) {
      return {
        kind: "duplicate_detection",
        quotaState,
        processed: 0,
        failed: 0,
        splits: 0,
        requests: 0,
        interrupted: false,
      };
    }

    try {
      const { groups, singletons } = buildSimilarTitleGroups(filteredCandidates);
      const selectedGroups = groups.slice(
        0,
        cfg.duplicateGroupBatchSize * maxBatches,
      );

      let singletonsMarked = 0;
      let singletonsFailed = 0;
      if (singletons.length > 0) {
        const singletonRows = singletons.map((item) => ({
          itemId: item.id,
          classifierType: FILLER_CLASSIFIER_TYPES.duplicate_detection,
          modelVersion: "prefilter_no_similar_v1",
          result: {
            sameProduct: false,
            reason: "no_similar_title_candidate",
          } as Prisma.InputJsonValue,
          confidence: 1,
          conflict: false,
        }));
        const canCreateMany =
          typeof (
            this.prisma.itemClassification as unknown as {
              createMany?: unknown;
            }
          )?.createMany === "function";
        if (canCreateMany && singletonRows.length >= 4) {
          // R10: Bulk insert singletons in chunks of 200 instead of 800 serial INSERTs
          // that previously stalled Postgres for 5-15s before the first LLM batch.
          for (let offset = 0; offset < singletonRows.length; offset += 200) {
            const chunk = singletonRows.slice(offset, offset + 200);
            try {
              const res = await (
                this.prisma.itemClassification as unknown as {
                  createMany: (args: {
                    data: typeof chunk;
                    skipDuplicates?: boolean;
                  }) => Promise<{ count: number }>;
                }
              ).createMany({ data: chunk, skipDuplicates: true });
              singletonsMarked += Number(res?.count ?? chunk.length);
            } catch (bulkError) {
              const detail = extractGatewayErrorDetails(bulkError);
              singletonsFailed += chunk.length;
              this.recordCategoryError(
                "duplicate_detection",
                `PERSIST_${detail.code}`,
                `singleton bulk persist failed: ${detail.reason}`,
                currentNow(),
              );
            }
          }
        } else {
          const settled = await Promise.allSettled(
            singletonRows.map((data) =>
              this.prisma.itemClassification.create({ data }),
            ),
          );
          for (const outcome of settled) {
            if (outcome.status === "fulfilled") {
              singletonsMarked += 1;
            } else {
              singletonsFailed += 1;
              const detail = extractGatewayErrorDetails(outcome.reason);
              this.recordCategoryError(
                "duplicate_detection",
                `PERSIST_${detail.code}`,
                `singleton persist failed: ${detail.reason}`,
                currentNow(),
              );
            }
          }
        }
        if (singletonsMarked > 0 || singletonsFailed > 0) {
          this.recordCategoryRunStats(
            "duplicate_detection",
            {
              processed: singletonsMarked,
              failed: singletonsFailed,
              splits: 0,
              requests: 0,
            },
            currentNow(),
          );
        }
      }

      const candidateFetchMs = Date.now() - fetchStartedAt;
      this.recordTimingEvent({
        atMs: currentNow().getTime(),
        kind: "duplicate_detection",
        candidateFetchMs,
      });

      if (selectedGroups.length === 0) {
        return {
          kind: "duplicate_detection",
          quotaState,
          processed: singletonsMarked,
          failed: singletonsFailed,
          splits: 0,
          requests: 0,
          interrupted: false,
          details: { singletonsMarked, groupsEvaluated: 0, candidateFetchMs },
        };
      }

      const configuredDupBatchSize = cfg.duplicateGroupBatchSize;
      const effectiveDupBatchSize = this.effectiveBatchSizeFor(
        "duplicate_detection",
        configuredDupBatchSize,
        now.getTime(),
      );
      // R10/R11: Bound duplicate batches by BOTH group count AND total member items
      // (default 64 items/batch, rollbackable to 48) so 16 small groups or 8-10 large
      // clusters pack efficiently without exploding into 120-item mega-requests.
      const packedGroupBatches = packEntriesByDualBudget(
        selectedGroups,
        (group) => ({
          chars: group.items.reduce(
            (sum, item) =>
              sum + item.titleRaw.length + Math.min(180, item.descriptionRaw?.length ?? 0),
            120,
          ),
          weight: group.items.length,
        }),
        {
          maxItems: effectiveDupBatchSize,
          maxChars: cfg.batchCharBudget,
          maxWeight: cfg.dupMaxItemsPerBatch,
        },
      );
      const selectedGroupBatches =
        packedGroupBatches.length <= maxBatches
          ? packedGroupBatches
          : [...packedGroupBatches]
              .sort((left, right) => {
                const leftMembers = left.reduce(
                  (sum, g) => sum + g.items.length,
                  0,
                );
                const rightMembers = right.reduce(
                  (sum, g) => sum + g.items.length,
                  0,
                );
                if (rightMembers !== leftMembers) {
                  return rightMembers - leftMembers;
                }
                return right.length - left.length;
              })
              .slice(0, maxBatches);
      if (packedGroupBatches.length > maxBatches) {
        const activeGroupItemIds = new Set(
          selectedGroupBatches.flatMap((b) =>
            b.flatMap((g) => g.items.map((item) => item.id)),
          ),
        );
        const singletonIds = new Set(singletons.map((s) => s.id));
        const unselectedIds = reservedIds.filter(
          (id) => !activeGroupItemIds.has(id) && !singletonIds.has(id),
        );
        if (unselectedIds.length > 0) {
          this.releaseInFlightItems("duplicate_detection", unselectedIds);
        }
      }
      const groupBatches = [...selectedGroupBatches].sort(
        (left, right) => left.length - right.length,
      );

      let processedItems = singletonsMarked;
      let duplicatesFlagged = 0;
      let failed = singletonsFailed;
      let splits = 0;
      let requests = 0;
      let dispatchedTopLevelBatches = 0;
      let interrupted = false;

      const persistedGroupIds = new Set<string>();
      const dupShouldContinue = () =>
        !interrupted && (shouldContinue ? shouldContinue() : true);

      await runWithConcurrency(
        groupBatches,
        batchConcurrency,
        async (batch) => {
          if (!dupShouldContinue()) {
            interrupted = true;
            return;
          }
          if (
            canStartNewBatch &&
            !canStartNewBatch(dispatchedTopLevelBatches)
          ) {
            interrupted = true;
            return;
          }
          const releaseDispatch = await this.acquireFillerDispatchSlot(
            batchConcurrency,
            dupShouldContinue,
          );
          if (!releaseDispatch) {
            interrupted = true;
            return;
          }
          dispatchedTopLevelBatches += 1;
          const startedAt = Date.now();
          let llmMsSum = 0;
          let persistMsSum = 0;
          let batchProcessedItems = 0;
          let batchFailedGroups = 0;
          let batchErrorRequests = 0;
          let batchHardInterrupted = false;
          let batchRecordedAdaptiveTimeout = false;
          const batchSplitCauses: FillerSplitCause[] = [];
          const batchTotalMembers = batch.reduce(
            (sum, g) => sum + g.items.length,
            0,
          );
          let outcome:
            | Awaited<
                ReturnType<
                  typeof executeSplittableBatch<
                    DuplicateCandidateGroup,
                    Record<string, unknown>
                  >
                >
              >
            | undefined;

          try {
            try {
              outcome = await executeSplittableBatch(
                batch,
                async (slice) => {
                  const pendingGroups = slice.filter(
                    (group) => !persistedGroupIds.has(group.groupId),
                  );
                  if (pendingGroups.length === 0) return [];
                  const expectedGroupIds = pendingGroups.map(
                    (group) => group.groupId,
                  );
                  type DuplicateVerdict = {
                    groupId: string;
                    sameProduct: boolean;
                    confidence: number;
                    canonicalTitleZh: string;
                    canonicalItemId: string | null;
                    duplicateItemIds: string[];
                    reasonZh: string;
                  };
                  const dupUserContent = JSON.stringify({
                    groups: pendingGroups.map((group) => ({
                      groupId: group.groupId,
                      titleSimilarity: group.maxSimilarity,
                      items: group.items.map((item) => {
                        const snippet = redactPublicListingText(
                          item.descriptionRaw?.slice(0, 180),
                        );
                        return {
                          id: item.id,
                          titleRaw:
                            redactPublicListingText(item.titleRaw) ??
                            item.titleRaw,
                          ...(item.titleZh ? { titleZh: item.titleZh } : {}),
                          priceCurrentJpy: item.priceCurrent,
                          ...(item.shippingFee != null
                            ? { shippingFeeJpy: item.shippingFee }
                            : {}),
                          conditionGrade: item.conditionGrade,
                          platform: item.source.displayName,
                          ...(snippet ? { descriptionSnippet: snippet } : {}),
                        };
                      }),
                    })),
                  });
                  const pendingMemberCount = pendingGroups.reduce(
                    (sum, g) => sum + g.items.length,
                    0,
                  );
                  const dupOutputBudget = estimateBatchOutputBudget({
                    task: "duplicate",
                    itemCount: pendingGroups.length,
                    memberCount: pendingMemberCount,
                    totalInputChars: dupUserContent.length,
                  });
                  const llmStart = Date.now();
                  const execution = await this.gateway.executeJson<{
                    groups?: unknown;
                  }>({
                    task: "cross_validation",
                    dataClass: "public_market",
                    costPolicy: "free_only",
                    priority: "background",
                    maxTokens: dupOutputBudget,
                    timeoutMs: cfg.timeoutDupMs,
                    responseSchema:
                      batchDuplicateDetectionSchema(expectedGroupIds),
                    messages: [
                      {
                        role: "system",
                        content:
                          '日本特摄中古同款归并审核员。逐组判断是否同一具体商品(版本/系列/型号/单品vs打包一致)，输出规范中文名canonicalTitleZh、代表canonicalItemId、应归并duplicateItemIds(仅限输入id且不含canonicalItemId)与简明判断理由reasonZh(<=45字，写清版次/型号/套装差异)。同IP不同型号或不同数量时sameProduct必须false。直接输出紧凑JSON：{"groups":[{"groupId":"...","sameProduct":true或false,"confidence":0到1,"canonicalTitleZh":"...","canonicalItemId":"...|null","duplicateItemIds":["..."],"reasonZh":"..."}]}。',
                      },
                      {
                        role: "user",
                        content: dupUserContent,
                      },
                    ],
                  });
                  llmMsSum += Date.now() - llmStart;

                  const parsedGroups = Array.isArray(execution.data.groups)
                    ? (execution.data.groups as DuplicateVerdict[])
                    : [];
                  const byGroupId = new Map(
                    parsedGroups.map((entry) => [entry.groupId, entry]),
                  );
                  const persisted: DuplicateVerdict[] = [];
                  const persistStart = Date.now();
                  for (const group of pendingGroups) {
                    if (persistedGroupIds.has(group.groupId)) continue;
                    const verdict = byGroupId.get(group.groupId);
                    if (!verdict) {
                      batchFailedGroups += 1;
                      for (const member of group.items) {
                        await this.recordFailedAttemptMarker(
                          member.id,
                          FILLER_FAILURE_CLASSIFIER_TYPES.duplicate_detection,
                          "missing_or_dropped_by_salvage",
                          now,
                        );
                      }
                      continue;
                    }
                    const validIds = new Set(group.items.map((item) => item.id));
                    const canonicalId =
                      verdict.canonicalItemId &&
                      validIds.has(verdict.canonicalItemId)
                        ? verdict.canonicalItemId
                        : group.items[0]!.id;
                    const dupIds = verdict.duplicateItemIds.filter(
                      (id) => validIds.has(id) && id !== canonicalId,
                    );
                    const isConfirmedDuplicate =
                      verdict.sameProduct &&
                      verdict.confidence >= 0.8 &&
                      dupIds.length > 0;

                    // Isolate per-group DB writes so one failing group never kills sibling groups.
                    try {
                      for (const member of group.items) {
                        await this.prisma.itemClassification.create({
                          data: {
                            itemId: member.id,
                            classifierType:
                              FILLER_CLASSIFIER_TYPES.duplicate_detection,
                            modelVersion: execution.model,
                            result: {
                              groupId: group.groupId,
                              sameProduct: verdict.sameProduct,
                              canonicalItemId: canonicalId,
                              canonicalTitleZh: verdict.canonicalTitleZh,
                              duplicateItemIds: dupIds,
                              reasonZh: verdict.reasonZh,
                            } as Prisma.InputJsonValue,
                            confidence: verdict.confidence,
                            conflict: false,
                          },
                        });
                      }

                      if (isConfirmedDuplicate) {
                        await this.prisma.item.updateMany({
                          where: { id: { in: dupIds } },
                          data: { suspectedDuplicate: true },
                        });
                        await this.prisma.reviewQueue.upsert({
                          where: {
                            itemId_status: {
                              itemId: canonicalId,
                              status: "pending",
                            },
                          },
                          update: {
                            reasons: ["ai:同款归并建议"],
                            fieldConfidences: {
                              duplicateMerge: verdict.confidence,
                            } as Prisma.InputJsonValue,
                            suggestedChanges: {
                              duplicateMerge: {
                                groupId: group.groupId,
                                canonicalItemId: canonicalId,
                                canonicalTitleZh: verdict.canonicalTitleZh,
                                duplicateItemIds: dupIds,
                                confidence: verdict.confidence,
                                reasonZh: verdict.reasonZh,
                              },
                            } as Prisma.InputJsonValue,
                          },
                          create: {
                            itemId: canonicalId,
                            status: "pending",
                            reasons: ["ai:同款归并建议"],
                            fieldConfidences: {
                              duplicateMerge: verdict.confidence,
                            } as Prisma.InputJsonValue,
                            suggestedChanges: {
                              duplicateMerge: {
                                groupId: group.groupId,
                                canonicalItemId: canonicalId,
                                canonicalTitleZh: verdict.canonicalTitleZh,
                                duplicateItemIds: dupIds,
                                confidence: verdict.confidence,
                                reasonZh: verdict.reasonZh,
                              },
                            } as Prisma.InputJsonValue,
                          },
                        });
                        duplicatesFlagged += dupIds.length;
                      }
                      persistedGroupIds.add(group.groupId);
                      batchProcessedItems += group.items.length;
                      persisted.push(verdict);
                    } catch (persistError) {
                      batchFailedGroups += 1;
                      const detail = extractGatewayErrorDetails(persistError);
                      const persistCode = detail.code.startsWith("PERSIST_")
                        ? detail.code
                        : `PERSIST_${detail.code}`;
                      this.recordCategoryError(
                        "duplicate_detection",
                        persistCode,
                        `group ${group.groupId}: ${detail.reason}`,
                        currentNow(),
                      );
                      for (const member of group.items) {
                        await this.recordFailedAttemptMarker(
                          member.id,
                          FILLER_FAILURE_CLASSIFIER_TYPES.duplicate_detection,
                          `${persistCode}: ${detail.reason}`,
                          now,
                        );
                      }
                    }
                  }
                  persistMsSum += Date.now() - persistStart;
                  return persisted;
                },
                {
                  minBatchSize: 1,
                  allowPartialResults: true,
                  smallBatchFirst: true,
                  shouldContinue: dupShouldContinue,
                  onSplit: (slice, splitError) => {
                    const detail = extractGatewayErrorDetails(splitError);
                    const splitNow = currentNow();
                    batchSplitCauses.push(classifySplitCause(detail));
                    const shrinkCause = classifyAdaptiveShrinkCause(detail);
                    if (!batchRecordedAdaptiveTimeout && shrinkCause) {
                      batchRecordedAdaptiveTimeout = true;
                      this.recordBatchTimeoutShrink(
                        "duplicate_detection",
                        slice.length,
                        configuredDupBatchSize,
                        cfg,
                        splitNow.getTime(),
                        shrinkCause,
                      );
                    }
                    const sliceMembers = slice.reduce(
                      (sum, g) => sum + g.items.length,
                      0,
                    );
                    this.recordCategoryError(
                      "duplicate_detection",
                      detail.code,
                      `split(${slice.length}g/${sliceMembers}m): ${detail.reason}`,
                      splitNow,
                    );
                  },
                },
              );
            } catch (batchError) {
              const code = extractGatewayErrorCode(batchError);
              if (code === "AI_BACKGROUND_QUOTA_STOPPED") {
                throw batchError;
              }
              const detail = extractGatewayErrorDetails(batchError);
              this.recordCategoryError(
                "duplicate_detection",
                detail.code,
                detail.reason,
                currentNow(),
              );
              batchHardInterrupted = true;
              interrupted = true;
              batchErrorRequests = 1;
            }
          } finally {
            releaseDispatch();
          }

          if (outcome) {
            for (const failedGroup of outcome.failedItems) {
              const detail = extractGatewayErrorDetails(failedGroup.error);
              for (const member of failedGroup.item.items) {
                await this.recordFailedAttemptMarker(
                  member.id,
                  FILLER_FAILURE_CLASSIFIER_TYPES.duplicate_detection,
                  `${detail.code}: ${detail.reason}`,
                  now,
                );
              }
            }
            if (outcome.failedItems.length > 0) {
              const sampleErr = extractGatewayErrorDetails(
                outcome.failedItems[0]!.error,
              );
              this.recordCategoryError(
                "duplicate_detection",
                sampleErr.code,
                `leaf_failed(${outcome.failedItems.length}): ${sampleErr.reason}`,
                currentNow(),
              );
            }
            batchFailedGroups += outcome.failedItems.length;
          }

          const batchSplits = outcome?.splits ?? 0;
          const batchRequests = (outcome?.requests ?? 0) + batchErrorRequests;
          processedItems += batchProcessedItems;
          failed += batchFailedGroups;
          splits += batchSplits;
          requests += batchRequests;

          const doneNow = currentNow();
          this.recordTimingEvent({
            atMs: doneNow.getTime(),
            kind: "duplicate_detection",
            llmBatchMs: llmMsSum || Date.now() - startedAt,
            persistMs: persistMsSum,
            splits: batchSplits,
            requests: batchRequests,
            batchItems: batch.length,
            batchMembers: batchTotalMembers,
            splitCauses: batchSplitCauses,
            isBatchCompletion: true,
          });

          if (
            batchSplits === 0 &&
            batchFailedGroups === 0 &&
            batchProcessedItems > 0
          ) {
            this.recordCleanBatchSuccess(
              "duplicate_detection",
              configuredDupBatchSize,
              cfg,
              doneNow.getTime(),
            );
          }

          if (
            batchProcessedItems > 0 ||
            batchFailedGroups > 0 ||
            batchSplits > 0 ||
            batchRequests > 0
          ) {
            this.recordCategoryRunStats(
              "duplicate_detection",
              {
                processed: batchProcessedItems,
                failed: batchFailedGroups,
                splits: batchSplits,
                requests: batchRequests,
              },
              doneNow,
            );
          }
          if (outcome?.interrupted || batchHardInterrupted) {
            interrupted = true;
          }
        },
        dupShouldContinue,
      );

      return {
        kind: "duplicate_detection",
        quotaState,
        processed: processedItems,
        failed,
        splits,
        requests,
        interrupted,
        details: {
          singletonsMarked,
          groupsEvaluated: selectedGroups.length,
          duplicatesFlagged,
          candidateFetchMs,
        },
      };
    } finally {
      this.releaseInFlightItems("duplicate_detection", reservedIds);
    }
  }

  private async runMarketContent(
    cfg: FillerConfig,
    quotaState: GatewayQuotaState,
    batchConcurrency: number,
    shouldContinue?: () => boolean,
    now = new Date(),
    currentNow: () => Date = () => now,
  ): Promise<FillerRunResult> {
    const nowMs = now.getTime();
    for (const [key, entry] of this.failedMarketTargetCooldowns.entries()) {
      if (entry.until <= nowMs) this.failedMarketTargetCooldowns.delete(key);
    }

    const dayStart = utcDayStart(now);
    const weekStart = utcWeekStart(now);
    const allDoneKey = `${dayStart.toISOString()}:${weekStart.toISOString()}`;
    if (this.marketAllDoneKey === allDoneKey) {
      return {
        kind: "market_content",
        quotaState,
        processed: 0,
        failed: 0,
        splits: 0,
        requests: 0,
        interrupted: false,
        details: { briefsGenerated: 0, targetsFailed: 0, targetsSkippedCooldown: 0, allDoneCached: true },
      };
    }
    type MarketTarget = {
      kind: MarketContentKind;
      segment: MarketSegmentSpec;
      targetKey: string;
      dbPeriod: typeof MARKET_BRIEF_DB_PERIOD;
      dbPeriodStart: Date;
      logicalPeriodStart: Date;
      periodEnd: Date;
    };
    const targets: MarketTarget[] = [];

    for (let segmentIndex = 0; segmentIndex < MARKET_CONTENT_SEGMENTS.length; segmentIndex += 1) {
      const segment = MARKET_CONTENT_SEGMENTS[segmentIndex]!;
      targets.push({
        kind: "price_guide",
        segment,
        targetKey: `price_guide:${segment.key}`,
        dbPeriod: MARKET_BRIEF_DB_PERIOD,
        dbPeriodStart: marketBriefDbPeriodStart(
          "price_guide",
          dayStart,
          segmentIndex,
        ),
        logicalPeriodStart: dayStart,
        periodEnd: new Date(dayStart.getTime() + 86_400_000),
      });
      targets.push({
        kind: "weekly_report",
        segment,
        targetKey: `weekly_report:${segment.key}`,
        dbPeriod: MARKET_BRIEF_DB_PERIOD,
        dbPeriodStart: marketBriefDbPeriodStart(
          "weekly_report",
          weekStart,
          segmentIndex,
        ),
        logicalPeriodStart: weekStart,
        periodEnd: new Date(weekStart.getTime() + 7 * 86_400_000),
      });
    }

    // R10: Batch-check existing market briefs in 1 query instead of 16 sequential findUnique calls.
    let existingPeriodStarts: Set<number> | null = null;
    const canFindManyBriefs =
      typeof (
        this.prisma.aiBrief as unknown as { findMany?: unknown }
      )?.findMany === "function";
    if (canFindManyBriefs) {
      try {
        const existingRows = await (
          this.prisma.aiBrief as unknown as {
            findMany: (args: {
              where: {
                period: typeof MARKET_BRIEF_DB_PERIOD;
                periodStart: { in: Date[] };
              };
              select: { periodStart: true };
            }) => Promise<Array<{ periodStart: Date }>>;
          }
        ).findMany({
          where: {
            period: MARKET_BRIEF_DB_PERIOD,
            periodStart: { in: targets.map((t) => t.dbPeriodStart) },
          },
          select: { periodStart: true },
        });
        existingPeriodStarts = new Set(
          existingRows
            .filter((r) => r?.periodStart instanceof Date)
            .map((r) => r.periodStart.getTime()),
        );
        if (existingPeriodStarts.size >= targets.length) {
          this.marketAllDoneKey = allDoneKey;
          return {
            kind: "market_content",
            quotaState,
            processed: 0,
            failed: 0,
            splits: 0,
            requests: 0,
            interrupted: false,
            details: { briefsGenerated: 0, targetsFailed: 0, targetsSkippedCooldown: 0 },
          };
        }
      } catch {
        existingPeriodStarts = null;
      }
    }

    let generated = 0;
    let failed = 0;
    let requests = 0;
    let targetsSkippedCooldown = 0;
    let existingMatchedCount = 0;
    let interrupted = false;
    let attempts = 0;
    const maxAttempts = Math.min(
      targets.length,
      Math.max(cfg.marketSegmentsPerCycle + 4, cfg.marketSegmentsPerCycle * 2),
    );

    let cursor = 0;
    while (
      cursor < targets.length &&
      generated < cfg.marketSegmentsPerCycle &&
      attempts < maxAttempts &&
      !interrupted
    ) {
      if (shouldContinue && !shouldContinue()) {
        interrupted = true;
        break;
      }

      const waveLimit = Math.max(
        1,
        Math.min(
          batchConcurrency,
          cfg.marketSegmentsPerCycle - generated,
          maxAttempts - attempts,
        ),
      );
      const wave: Array<{
        target: MarketTarget;
        cooldownKey: string;
        sampleItems: Array<{
          id: string;
          titleRaw: string;
          titleZh: string | null;
          priceCurrent: number;
          shippingFee: number | null;
          quantityEst: number | null;
          conditionGrade: ConditionGrade;
          categoryToyType: ToyType;
          listingType: string;
          status: string;
          detectedAt: Date;
          source: { displayName: string };
        }>;
      }> = [];

      while (cursor < targets.length && wave.length < waveLimit) {
        const target = targets[cursor]!;
        cursor += 1;
        const cooldownKey = `${target.targetKey}:${target.logicalPeriodStart.toISOString()}`;
        const cooldownEntry = this.failedMarketTargetCooldowns.get(cooldownKey);
        if (cooldownEntry !== undefined && cooldownEntry.until > nowMs) {
          targetsSkippedCooldown += 1;
          continue;
        }

        if (existingPeriodStarts) {
          if (existingPeriodStarts.has(target.dbPeriodStart.getTime())) {
            existingMatchedCount += 1;
            continue;
          }
        } else {
          const existing = await this.prisma.aiBrief.findUnique({
            where: {
              period_periodStart: {
                period: target.dbPeriod,
                periodStart: target.dbPeriodStart,
              },
            },
            select: { id: true },
          });
          if (existing) {
            existingMatchedCount += 1;
            continue;
          }
        }

        const marketSampleSelect = {
          id: true,
          titleRaw: true,
          titleZh: true,
          priceCurrent: true,
          shippingFee: true,
          quantityEst: true,
          conditionGrade: true,
          categoryToyType: true,
          listingType: true,
          status: true,
          detectedAt: true,
          source: { select: { displayName: true } },
        } as const;

        let sampleItems = await this.prisma.item.findMany({
          where: {
            ...publicFillerItemWhere(),
            ...target.segment.where,
          },
          select: marketSampleSelect,
          orderBy: [{ detectedAt: "desc" }, { id: "asc" }],
          take: 120,
        });
        // R7: If `shf` segment has <3 items tagged with collectibleSeries="shf",
        // fall back to title-based SHF/真骨彫 matching so market_content never stalls at 14/16 or 15/16.
        if (sampleItems.length < 3 && target.segment.key === "shf") {
          sampleItems = await this.prisma.item.findMany({
            where: {
              ...publicFillerItemWhere(),
              OR: [
                { collectibleSeries: "shf" },
                { titleRaw: { contains: "Figuarts", mode: "insensitive" } },
                { titleRaw: { contains: "SHF", mode: "insensitive" } },
                { titleRaw: { contains: "真骨彫" } },
                { titleRaw: { contains: "フィギュアーツ" } },
              ],
            },
            select: marketSampleSelect,
            orderBy: [{ detectedAt: "desc" }, { id: "asc" }],
            take: 120,
          });
        }
        if (sampleItems.length < 3) continue;

        wave.push({ target, cooldownKey, sampleItems });
      }

      if (wave.length === 0) break;

      let quotaStoppedError: unknown = null;
      await Promise.all(
        wave.map(async ({ target, cooldownKey, sampleItems }) => {
          const priceStats = summarizePrices(
            sampleItems.map((item) => item.priceCurrent),
          );
          const byToyType = new Map<string, number[]>();
          for (const item of sampleItems) {
            const list = byToyType.get(item.categoryToyType) ?? [];
            list.push(item.priceCurrent);
            byToyType.set(item.categoryToyType, list);
          }
          const toyTypeBreakdown = [...byToyType.entries()].map(
            ([toyType, prices]) => ({
              toyType,
              stats: summarizePrices(prices),
            }),
          );

          attempts += 1;
          requests += 1;
          try {
            const execution = await this.gateway.executeJson<
              Record<string, unknown>
            >({
              task: "market_analysis",
              dataClass: "public_market",
              costPolicy: "free_only",
              priority: "background",
              maxTokens: 8_192,
              responseSchema: MARKET_CONTENT_BRIEF_SCHEMA,
              messages: [
                {
                  role: "system",
                  content:
                    '你是日本特摄中古行情研究员。只依据输入的公开在售商品统计与样本，生成极简简体中文价格指南或周报素材（仅落库供内部审核，不自动发布）。严格引用输入中的真实日元价格区间与样本数，严禁编造未出现的成交价或销量。控制篇幅：summaryZh<=200字，priceGuide 3-6条，weeklyHighlightsZh 3-5条，risksZh 2-4条，suggestedKeywords 5-8条。直接输出紧凑严格 JSON：{"kind":"price_guide|weekly_report","segmentKey":"...","titleZh":"...","summaryZh":"...","priceGuide":[{"subCategoryZh":"...","priceBandJpy":"...","jianlouThresholdJpy":"...","notesZh":"..."}],"weeklyHighlightsZh":["..."],"risksZh":["..."],"suggestedKeywords":["..."],"confidence":0到1}。',
                },
                {
                  role: "user",
                  content: JSON.stringify({
                    kind: target.kind,
                    segmentKey: target.segment.key,
                    segmentLabelZh: target.segment.labelZh,
                    periodStart: target.logicalPeriodStart.toISOString(),
                    sampleCount: sampleItems.length,
                    overallPriceStatsJpy: priceStats,
                    toyTypeBreakdown,
                    representativeListings: sampleItems
                      .slice(0, 18)
                      .map((item) => {
                        const title =
                          redactPublicListingText(
                            item.titleZh || item.titleRaw,
                          ) ?? item.titleRaw;
                        const titleRaw =
                          redactPublicListingText(item.titleRaw) ??
                          item.titleRaw;
                        return {
                          title,
                          ...(titleRaw !== title ? { titleRaw } : {}),
                          priceJpy: item.priceCurrent,
                          shippingFeeJpy: item.shippingFee,
                          quantityEst: item.quantityEst,
                          condition: item.conditionGrade,
                          toyType: item.categoryToyType,
                          listingType: item.listingType,
                          platform: item.source.displayName,
                        };
                      }),
                  }),
                },
              ],
            });

            const upsertArgs = buildMarketBriefUpsertArgs({
              kind: target.kind,
              targetKey: target.targetKey,
              segmentKey: target.segment.key,
              dbPeriod: target.dbPeriod,
              dbPeriodStart: target.dbPeriodStart,
              logicalPeriodStart: target.logicalPeriodStart,
              periodEnd: target.periodEnd,
              model: execution.model,
              data: execution.data,
              sampleCount: sampleItems.length,
              overallPriceStatsJpy: priceStats,
            });

            await this.prisma.aiBrief.upsert(upsertArgs);
            this.failedMarketTargetCooldowns.delete(cooldownKey);
            generated += 1;
            const doneNow = currentNow();
            this.recordTimingEvent({
              atMs: doneNow.getTime(),
              kind: "market_content",
              splits: 0,
              requests: 1,
              batchItems: 1,
              isBatchCompletion: true,
            });
            this.recordCategoryRunStats(
              "market_content",
              { processed: 1, failed: 0, splits: 0, requests: 1 },
              doneNow,
            );
          } catch (error) {
            const code = extractGatewayErrorCode(error);
            const detail = extractGatewayErrorDetails(error);
            const errNow = currentNow();
            this.recordCategoryError(
              "market_content",
              detail.code,
              `${target.targetKey}: ${detail.reason}`,
              errNow,
            );
            if (code === "AI_BACKGROUND_QUOTA_STOPPED") {
              quotaStoppedError = error;
              return;
            }
            if (code && MARKET_HARD_STOP_CODES.has(code)) {
              interrupted = true;
              this.recordCategoryRunStats(
                "market_content",
                { processed: 0, failed: 0, splits: 0, requests: 1 },
                errNow,
              );
              return;
            }
            failed += 1;
            const prevFailure = this.failedMarketTargetCooldowns.get(cooldownKey);
            const failures = (prevFailure?.failures ?? 0) + 1;
            // R7: Progressive short retry backoff (5m -> 15m -> 45m, capped at 60m
            // and never beyond periodEnd) so a single transient timeout never locks
            // market_content at 15/16 for 24h-7d.
            const backoffMs = Math.min(
              60 * 60_000,
              cfg.marketRetryCooldownMs * Math.pow(3, Math.min(2, failures - 1)),
            );
            const retryAt = Math.min(
              target.periodEnd.getTime(),
              errNow.getTime() + backoffMs,
            );
            this.failedMarketTargetCooldowns.set(cooldownKey, {
              until: retryAt,
              failures,
            });
            this.recordCategoryRunStats(
              "market_content",
              { processed: 0, failed: 1, splits: 0, requests: 1 },
              errNow,
            );
            this.logger.warn(
              `Market content target ${target.targetKey} (${target.logicalPeriodStart.toISOString()}) failed #${failures} (${detail.code}); retrying after ${Math.round((retryAt - errNow.getTime()) / 1000)}s: ${sanitizeFillerErrorReason(detail.reason)}`,
            );
          }
        }),
      );

      if (quotaStoppedError) {
        throw quotaStoppedError;
      }
    }

    if (
      !interrupted &&
      failed === 0 &&
      targetsSkippedCooldown === 0 &&
      existingMatchedCount + generated >= targets.length
    ) {
      this.marketAllDoneKey = allDoneKey;
    }

    return {
      kind: "market_content",
      quotaState,
      processed: generated,
      failed,
      splits: 0,
      requests,
      interrupted,
      details: {
        briefsGenerated: generated,
        targetsFailed: failed,
        targetsSkippedCooldown,
      },
    };
  }
}
