import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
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
  backfill: 3,
  deep_analysis: 3,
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
export const DEFAULT_FILLER_POISON_TAIL_ESCALATE_THRESHOLD = 3;
export const DEFAULT_FILLER_POISON_TAIL_PARK_THRESHOLD = 4;
export const DEFAULT_FILLER_POISON_TAIL_TIER1_COOLDOWN_MS = 24 * 60 * 60_000;
export const DEFAULT_FILLER_POISON_TAIL_TIER2_COOLDOWN_MS =
  7 * 24 * 60 * 60_000;
export const DEFAULT_FILLER_POISON_RETRY_BATCH_MAX = 1;
export const DEFAULT_FILLER_POISON_RETRY_DESC_MAX_CHARS = 400;
export const POISON_TAIL_STATUS_SAMPLE_LIMIT = 200;
export const DEFAULT_FILLER_CYCLE_TIME_BUDGET_MS = 180_000;
export const DEFAULT_FILLER_MARKET_RETRY_COOLDOWN_MS = 15 * 60_000;
export const DEFAULT_FILLER_PREFETCH_TTL_MS = 180_000;
export const DEFAULT_FILLER_PREFETCH_QUEUE_DEPTH = 3;
export const DEFAULT_FILLER_PEER_STATS_CACHE_TTL_MS = 120_000;
export const DEFAULT_FILLER_BACKFILL_BATCH_SIZE = 14;
export const DEFAULT_FILLER_DEEP_ANALYSIS_BATCH_SIZE = 16;
export const DEFAULT_FILLER_DUPLICATE_GROUP_BATCH_SIZE = 12;
export const DEFAULT_FILLER_SHORT_BATCH_MAX = 14;
export const DEFAULT_FILLER_MEDIUM_BATCH_MAX = 12;
export const DEFAULT_FILLER_LONG_BATCH_MAX = 8;
export const DEFAULT_FILLER_DEEP_SHORT_BATCH_MAX = 16;
export const DEFAULT_FILLER_DEEP_MEDIUM_BATCH_MAX = 12;
export const DEFAULT_FILLER_DEEP_LONG_BATCH_MAX = 8;
export const DEFAULT_FILLER_HIGH_RISK_BATCH_MAX = 10;
export const DEFAULT_FILLER_DEEP_HIGH_RISK_BATCH_MAX = 10;
export const DEFAULT_FILLER_OUTPUT_TOKEN_BUDGET = MEGASEEK_MAX_OUTPUT_TOKENS;
export const DEFAULT_FILLER_BATCH_OUTPUT_WEIGHT_BUDGET = 12_800;
export const DEFAULT_FILLER_DESC_MAX_CHARS = 1_200; // R17 input uplift (env AI_FILLER_DESC_MAX_CHARS rollback)
export const DEFAULT_FILLER_DUP_MAX_ITEMS_PER_BATCH = 48;
export const DEFAULT_FILLER_TIMEOUT_SHORT_MS = 120_000;
export const DEFAULT_FILLER_TIMEOUT_MEDIUM_MS = 150_000;
export const DEFAULT_FILLER_TIMEOUT_HEAVY_MS = 180_000;
export const DEFAULT_FILLER_TIMEOUT_DUP_MS = 150_000;
export const DEFAULT_FILLER_LONG_TAIL_PRE_SPLIT_TARGET_MS = 95_000;
export const DEFAULT_FILLER_LONG_TAIL_SLOW_THRESHOLD_MS = 110_000;
export const DEFAULT_FILLER_BACKFILL_PRE_SPLIT_TARGET_MS = 82_000;
export const DEFAULT_FILLER_BACKFILL_PREDICTED_OUTPUT_TOKEN_TARGET = 7_800;
export const DEFAULT_FILLER_DISPATCH_QUEUE_BUFFER = 1;
export const DEFAULT_FILLER_DISPATCH_MAX_EST_QUEUE_WAIT_MS = 60_000;
export const DEFAULT_FILLER_DEFER_ALIGN_WAIT_MS = 5_000;
export const DEFAULT_FILLER_DEFER_ALIGN_MAX_WAITERS = 2;
export const DEFAULT_FILLER_SUSTAINED_MIN_RATE_PER_DAY = 55_000_000;
export const DEFAULT_FILLER_SUSTAINED_MIN_UTIL_RATIO = 0.78;
export const DEFAULT_FILLER_SUSTAINED_MIN_TOK_PER_REQ = 13_000;
export const DEFAULT_FILLER_SUSTAINED_DEGRADE_DURATION_MS = 30 * 60_000;
export const DEFAULT_FILLER_BATCH_STAGGER_SIZE_DELTA = 2;
export const DEFAULT_FILLER_BATCH_STAGGER_TARGET_JITTER_MS = 6_000;
export const DEFAULT_FILLER_CONC_CAP_BACKFILL_BOOST_ITEMS = 2;
export const DEFAULT_FILLER_CONC_CAP_DEEP_BOOST_ITEMS = 3;
export const DEFAULT_FILLER_CONC_CAP_DUP_BOOST_GROUPS = 4;
export const DEFAULT_FILLER_CONC_CAP_DESC_MAX_CHARS = 1_350;
export const DEFAULT_FILLER_CONC_CAP_DUP_SNIPPET_MAX_CHARS = 680;
export const DEFAULT_FILLER_CONC_CAP_MAX_SPLIT_RATE = 0.08;
export const DEFAULT_FILLER_CONC_CAP_MAX_P95_MS = 125_000;
export const DEFAULT_FILLER_EMPTY_RETRY_DELAY_MS = 300;
export type FillerOutputRichness = "balanced" | "compact";
export const DEFAULT_FILLER_OUTPUT_RICHNESS: FillerOutputRichness = "balanced";
const FILLER_TIMING_WINDOW_MS = 15 * 60_000;
const FILLER_LONG_TIMING_WINDOW_MS = 60 * 60_000;
const MAX_FILLER_TIMING_EVENTS = 4_000;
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
  // R12: Pure transient upstream EMPTY_RESPONSE (without finish_reason=length)
  // is retried on the same slice once and must NOT shrink healthy bucket caps.
  // Truncated empties (finish_reason=length / TRUNCATED_EMPTY) already classify
  // as "truncation" above and still trigger direct half-batch step-down.
  if (cause === "empty") return null;
  if (
    cause === "truncation" ||
    cause === "invalid_json" ||
    cause === "schema"
  ) {
    return "truncation";
  }
  return null;
}

/**
 * R11/R12: Output richness switch (rollbackable via AI_FILLER_OUTPUT_RICHNESS=compact).
 * - "balanced" (default): procurement card richness (descriptionZh <= 80,
 *   four procurement comments <= 40, condition/shipping <= 20) leveraging public
 *   peerMarketContext / priceHistoryContext / attributeContext while strictly
 *   keeping factual/anti-hallucination and risk-flag guardrails.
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
      : "精炼充实勿套话（结合peerMarketContext/priceHistoryContext/attributeContext写明具体缺件/配件/瑕疵/版次与价差要点）";
  return `日本特摄中古批量翻译与采购分析引擎。${styleHint}：1) titleZh必填准确中文勿照抄日文(保留DX/CSM/SHF/真骨彫/型号)；descriptionZh提炼缺件/瑕疵/配件/版次与成色要点<=${descCap}字(无描述或无重点填null)；conditionZh/shippingZh<=${metaCap}字(无则null)；2) normalizedTitle与枚举：categoryIp(kamen_rider|ultraman|super_sentai|godzilla|other|unknown)、categoryToyType(figure[SHF/真骨彫/SIC]|dx_belt[ベルト/ドライバー/CSM]|henshin_item|shokugan[装动/掌动/SHODO/CONVERGE]|sofubi|model[Figure-rise]|gashapon|medal|finger_puppet|set|other|unknown)、manufacturer(bandai_spirits|bandai|banpresto|megahouse|plex|other|unknown)、conditionGrade(new_sealed|like_new|used|stained_or_damaged|junk|unknown)、quantityEst；3) 四项采购简评每项<=${commentCap}字勿复述标题价位：sellingPointsZh/jianlouRationaleZh/priceComparisonZh/conditionSummaryZh，严格据peerPriceStatsJpy与priceHistoryContext引用真实日元数字(缺失或count<3写"同类样本不足")。禁编造；deterministicFacts示空箱/缺本体/任选其一/ジャンク时绝不写完整品捡漏。覆盖全itemId，输出紧凑JSON：{"items":[{"itemId":"...","titleZh":"...","descriptionZh":"...|null","conditionZh":"...|null","shippingZh":"...|null","normalizedTitle":"...|null","categoryIp":"...","categoryToyType":"...","manufacturer":"...","conditionGrade":"...","quantityEst":整数或null,"sellingPointsZh":"...","jianlouRationaleZh":"...","priceComparisonZh":"...","conditionSummaryZh":"...","confidence":0到1}]}。`;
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
    .normalize("NFKC")
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[已脱敏]")
    .replace(
      /(?:\(?0[789]0\)?[-.\s]?\d{4}[-.\s]?\d{4}\b|(?:\+81[-.\s]?|0)(?:[789]0|50|120)[-.\s]?\d{3,4}[-.\s]?\d{3,4}\b|\b(?:\+81|0)\d{1,4}[-.\s]\d{2,4}[-.\s]\d{3,4}\b|\b1[3-9]\d[-.\s]?\d{4}[-.\s]?\d{4}\b)/g,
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


/**
 * R21: whole-payload PII sweep. Per-field redaction misses unredacted
 * derived fields (platform/manufacturer/deterministicFacts/catalog) and
 * cross-field assembly; a single residual phone blocked a whole dup batch
 * at the egress guard in production. Recursively redact every string value
 * in the assembled public payload before serialization. Numbers/booleans
 * pass through untouched (prices/years/model numbers are not PII).
 */
export function sanitizePublicPayloadPii<T>(value: T): { value: T; strippedCount: number } {
  let strippedCount = 0;
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") {
      const redacted = redactPublicListingText(v) ?? "";
      if (redacted !== v) strippedCount += 1;
      return redacted;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, entry] of Object.entries(v as Record<string, unknown>)) {
        out[k] = walk(entry);
      }
      return out;
    }
    return v;
  };
  return { value: walk(value) as T, strippedCount };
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
  // R10/R11/R12 slot utilization, split governance & tok/req tuning (all env-rollbackable)
  prefetchEnabled: boolean;
  prefetchTtlMs: number;
  prefetchQueueDepth: number;
  pipelineMultiKind: boolean;
  peerStatsCacheTtlMs: number;
  sizeBucketingEnabled: boolean;
  outputBudgetSizingEnabled: boolean;
  outputTokenBudget: number;
  shortBatchMax: number;
  mediumBatchMax: number;
  longBatchMax: number;
  deepShortBatchMax: number;
  deepMediumBatchMax: number;
  deepLongBatchMax: number;
  highRiskBatchMax: number;
  deepHighRiskBatchMax: number;
  batchOutputWeightBudget: number;
  descMaxChars: number;
  dupMaxItemsPerBatch: number;
  timeoutShortMs: number;
  timeoutMediumMs: number;
  timeoutHeavyMs: number;
  timeoutDupMs: number;
  outputRichness: FillerOutputRichness;
  emptyRetryOnceEnabled: boolean;
  emptyRetryDelayMs: number;
  truncationHalfBatchDirect: boolean;
  richInputContextEnabled: boolean;
  // R13 long-tail batch governor (proactive pre-dispatch split & slow-batch trim)
  longTailGovernorEnabled: boolean;
  longTailPreSplitTargetMs: number;
  longTailSlowThresholdMs: number;
  // R14 dispatch gate, backfill long-tail output-token pre-split & advance prefetch
  dispatchGateEnabled: boolean;
  dispatchQueueBuffer: number;
  dispatchMaxEstQueueWaitMs: number;
  // R42 pacing-aware dispatch gate
  dispatchPacingAwareGateEnabled: boolean;
  backfillTailGovernorEnabled: boolean;
  backfillPreSplitTargetMs: number;
  backfillPredictedOutputTokenTarget: number;
  prefetchAdvanceEnabled: boolean;
  // R15 fast startup warmup prefetch, slot-release defer alignment & 60m sustained guard
  startupWarmupPrefetchEnabled: boolean;
  deferAlignEnabled: boolean;
  deferAlignWaitMs: number;
  deferAlignMaxWaiters: number;
  sustainedGuardEnabled: boolean;
  sustainedMinRatePerDay: number;
  sustainedMinUtilRatio: number;
  sustainedMinTokPerReq: number;
  sustainedDegradeDurationMs: number;
  // R16 batch completion desynchronization (staggered batch sizes & pre-split jitter)
  batchStaggerEnabled: boolean;
  batchStaggerSizeDelta: number;
  batchStaggerTargetJitterMs: number;
  // R16b effBg=2 batch compensation (higher safe batch/tokReq within 16384 output ceiling)
  concCapBatchBoostEnabled: boolean;
  concCapBackfillBoostItems: number;
  concCapDeepBoostItems: number;
  concCapDupBoostGroups: number;
  concCapDescMaxChars: number;
  concCapBoostTier2Enabled: boolean;
  // R26 conc3 clean boost (effBg=3, no cap, strong safety evidence)
  conc3BoostEnabled: boolean;
  // R32 boost success-rate gate uses a rolling 15m window instead of the
  // UTC-day cumulative rate (early-day failures blocked tier2 all day)
  boostSrWindowEnabled: boolean;
  // R33 tier2/conc3 p95 gate: 75s kept tier2 off most of the 2026-12-31
  // long windows (batch p95 naturally 65-88s at tier1 sizes; severe line
  // stays 125s). Env AI_FILLER_BOOST_TIER2_P95_GATE_MS=75000 rolls back.
  boostTier2P95GateMs: number;
  // R46 conc3 tier2 sr gate (permille): 997 kept tier2 at 11/63 samples in
  // the 2027-01-01 long window (window sr naturally 0.992-0.997 at tier1
  // sizes, split<=0.05, p95<=57s, zero 429, rate 65.5M/day). 990 aligns
  // with the severe sr line; split/p95/req gates unchanged. Env
  // AI_FILLER_CONC3_TIER2_SR_GATE_PERMILLE=997 rolls back.
  conc3Tier2SrGatePermille: number;
  // R56 long-term first batch: once the deep backlog is cleared, idle quota
  // rechecks items whose latest deep analysis is older than minAge. Default
  // OFF; enable via AI_FILLER_DEEP_RECHECK_ENABLED=true after idle-quota
  // measurement. Primary (never-analyzed) items always win: the fallback
  // only runs when the primary query returns zero rows.
  deepRecheckEnabled: boolean;
  deepRecheckMinAgeMs: number;
  // R57 poison-tail governance: escalate failure cooldown on repeated
  // ItemClassification failure rows (>=3 -> 24h tier1, >=4 -> 7d tier2 park)
  // and shed retry load (leaf-first small batch + shorter description cap) for
  // items with prior failures. Both are independently env-rollbackable.
  poisonTailEnabled: boolean;
  poisonTailTier1CooldownMs: number;
  poisonTailTier2CooldownMs: number;
  poisonRetryLoadShedEnabled: boolean;
  poisonRetryBatchMax: number;
  poisonRetryDescMaxChars: number;
  // Runtime flag stamped on effectiveCfg when batch compensation is active
  batchBoostActive?: boolean;
};

export type ConcurrencyCapBatchBoostDecision = {
  enabled: boolean;
  batchBoostActive: boolean;
  boostTier: 0 | 1 | 2;
  tier2BlockedReason: string | null;
  reason: string | null;
  blockedReason: string | null;
  effectiveBgConcurrency: number;
  learnedConcurrencyCap: number | null;
  appliedBoosts: {
    backfillItemsDelta: number;
    deepItemsDelta: number;
    dupGroupsDelta: number;
    dupMaxItemsDelta: number;
    descMaxChars: number;
    dupSnippetMaxChars: number;
    backfillPreSplitTargetDeltaMs: number;
    backfillOutputTargetDeltaTokens: number;
    outputWeightBudget: number;
  };
  effectiveBatchSizes: {
    backfill: number;
    deep_analysis: number;
    duplicate_detection: number;
    dupMaxItemsPerBatch: number;
  };
  safetyObserved: {
    quotaState: GatewayQuotaState;
    cooldownActive: boolean;
    splitRate15m: number | null;
    requests15m: number;
    successRate: number | null;
    successRateSource: "window15m" | "today" | null;
    upstreamP95Ms: number | null;
    pacingIntervalMs: number;
    tier2RequestsGate: number;
  };
};

export type BoostSrSnapshot = {
  atMs: number;
  processed: number;
  failed: number;
};

/**
 * R32: rolling-window success rate from cumulative counter snapshots.
 * Returns null until the window spans >=10m with >=100 item attempts,
 * so callers fall back to the UTC-day cumulative rate after deploys.
 */
export function computeWindowSuccessRate(
  snapshots: BoostSrSnapshot[],
  nowMs: number,
  windowMs = 15 * 60_000,
): { successRate: number; attempts: number; spanMs: number } | null {
  if (snapshots.length < 2) return null;
  const latest = snapshots[snapshots.length - 1]!;
  const cutoff = nowMs - windowMs;
  let base: BoostSrSnapshot | null = null;
  for (const s of snapshots) {
    if (s.atMs <= cutoff) base = s;
    else break;
  }
  base ??= snapshots[0]!;
  const spanMs = latest.atMs - base.atMs;
  if (spanMs < 10 * 60_000) return null;
  const processed = latest.processed - base.processed;
  const failed = latest.failed - base.failed;
  if (processed < 0 || failed < 0) return null;
  const attempts = processed + failed;
  if (attempts < 100) return null;
  return {
    successRate: Number((processed / attempts).toFixed(4)),
    attempts,
    spanMs,
  };
}

/**
 * R16b: Pure evaluator for effBg=2 batch compensation.
 * Automatically boosts backfill/deep/duplicate batch caps & public input
 * richness (+20-30% tok/req) when running at effBg=2 (e.g. learnedConcurrencyCap=2)
 * so 2-slot throughput holds 55-60M/day, while auto-blocking immediately if
 * quota degrades, 429 cooldown is active, splitRate >= 0.08, successRate < 0.99,
 * or upstream p95 > 125s.
 */
export function evaluateConcurrencyCapBatchBoost(params: {
  cfg: FillerConfig;
  effectiveBgConcurrency: number;
  learnedConcurrencyCap: number | null;
  quotaState: GatewayQuotaState;
  cooldownActive: boolean;
  splitRate15m: number | null;
  requests15m: number;
  successRate: number | null;
  successRateSource?: "window15m" | "today" | null;
  attemptsToday: number;
  upstreamP95Ms: number | null;
  latencySamples15m: number;
  pacingIntervalMs?: number;
}): ConcurrencyCapBatchBoostDecision {
  const { cfg } = params;
  // R44: tier2 conc3 req gate (40/15m) is structurally unreachable when
  // TPM pacing binds (production 2027-01-01: interval ~26s caps dispatch
  // at ~34/15m, req15 stuck 22-34, tier2 never fired despite sr=1,
  // split 0.045, zero 429). Scale the gate to 65% of the pacing-admissible
  // request count, floored at the cap2 tier2 gate (20), capped at 40.
  // Roll back via AI_FILLER_DISPATCH_PACING_AWARE_GATE_ENABLED=false
  // (caller then passes pacingIntervalMs=0, gate stays 40).
  const pacingIntervalMs =
    Number.isFinite(params.pacingIntervalMs) && (params.pacingIntervalMs ?? 0) > 0
      ? Math.round(params.pacingIntervalMs!)
      : 0;
  const tier2RequestsGate =
    pacingIntervalMs > 0
      ? Math.min(
          40,
          Math.max(20, Math.floor(((15 * 60_000) / pacingIntervalMs) * 0.65)),
        )
      : 40;
  const safetyObserved = {
    quotaState: params.quotaState,
    cooldownActive: params.cooldownActive,
    splitRate15m: params.splitRate15m,
    requests15m: params.requests15m,
    successRate: params.successRate,
    successRateSource:
      params.successRateSource ??
      (typeof params.successRate === "number" ? "today" : null),
    upstreamP95Ms: params.upstreamP95Ms,
    pacingIntervalMs,
    tier2RequestsGate,
  };
  const zeroBoosts = {
    backfillItemsDelta: 0,
    deepItemsDelta: 0,
    dupGroupsDelta: 0,
    dupMaxItemsDelta: 0,
    descMaxChars: cfg.descMaxChars,
    dupSnippetMaxChars: cfg.richInputContextEnabled ? 480 : 180,
    backfillPreSplitTargetDeltaMs: 0,
    backfillOutputTargetDeltaTokens: 0,
    outputWeightBudget: cfg.batchOutputWeightBudget,
  };
  const baseBatchSizes = {
    backfill: cfg.backfillBatchSize,
    deep_analysis: cfg.deepAnalysisBatchSize,
    duplicate_detection: cfg.duplicateGroupBatchSize,
    dupMaxItemsPerBatch: cfg.dupMaxItemsPerBatch,
  };
  const inactive = (blockedReason: string | null): ConcurrencyCapBatchBoostDecision => ({
    enabled: cfg.concCapBatchBoostEnabled,
    batchBoostActive: false,
    boostTier: 0,
    tier2BlockedReason: blockedReason,
    reason: null,
    blockedReason,
    effectiveBgConcurrency: params.effectiveBgConcurrency,
    learnedConcurrencyCap: params.learnedConcurrencyCap,
    appliedBoosts: zeroBoosts,
    effectiveBatchSizes: baseBatchSizes,
    safetyObserved,
  });

  if (!cfg.concCapBatchBoostEnabled) return inactive("disabled");
  if (params.quotaState !== "normal") return inactive("quota_not_normal");
  if (params.cooldownActive) return inactive("cooldown_active");
  // R26: effBg=3 with no learned cap and strong clean evidence (R25:
  // 2h no 429, req15m=58, split=0, sr=0.9975, p95=56.7s) may boost batch
  // sizes to lift tok/req toward 80M/day. TPM pacing gate (estimate*1.3)
  // still bounds dispatch; any safety line broken -> inactive immediately.
  const conc3 = params.effectiveBgConcurrency >= 3;
  // R27 hysteresis: production 2026-12-31 long window showed split15m
  // 0.0638 (3/47, split60 only 0.025) flipping conc3 boost fully off,
  // batch 18/20 -> 14/16, repeatedly. Mild evidence breaches now degrade
  // to tier1 instead of inactive; severe lines below (split>=0.08,
  // sr<0.99, p95>125s, quota/cooldown/cap) still turn boost fully off.
  let conc3DegradedReason: string | null = null;
  if (conc3) {
    if (!cfg.conc3BoostEnabled) return inactive("concurrency_3_active");
    if (params.learnedConcurrencyCap !== null)
      return inactive("conc3_cap_present");
    if (params.requests15m < 20)
      return inactive("conc3_insufficient_requests");
    if (params.requests15m < tier2RequestsGate)
      conc3DegradedReason = "conc3_insufficient_requests";
    if (typeof params.splitRate15m !== "number")
      return inactive("conc3_split_rate");
    // R29: 0.03 gate kept tier2 off most of the 2026-12-31 long window
    // (split15 ~0.038, split60 0.028, sr 0.999, p95 65s). 0.05 still
    // degrades before the severe 0.08 line; cap-2 tier2 gate is 0.06.
    if (params.splitRate15m > 0.05)
      conc3DegradedReason ??= "conc3_split_rate";
    if (typeof params.successRate !== "number")
      return inactive("conc3_success_rate");
    if (params.successRate * 1000 < cfg.conc3Tier2SrGatePermille)
      conc3DegradedReason ??= "conc3_success_rate";
    if (typeof params.upstreamP95Ms !== "number")
      return inactive("conc3_p95");
    if (params.upstreamP95Ms > cfg.boostTier2P95GateMs)
      conc3DegradedReason ??= "conc3_p95";
  }
  if (params.effectiveBgConcurrency < 2) {
    return inactive("concurrency_below_2");
  }
  if (
    params.requests15m >= 5 &&
    typeof params.splitRate15m === "number" &&
    params.splitRate15m >= DEFAULT_FILLER_CONC_CAP_MAX_SPLIT_RATE
  ) {
    return inactive("split_rate_elevated");
  }
  if (
    params.attemptsToday >= 10 &&
    typeof params.successRate === "number" &&
    params.successRate < 0.99
  ) {
    return inactive("success_rate_below_99pct");
  }
  if (
    params.latencySamples15m >= 5 &&
    typeof params.upstreamP95Ms === "number" &&
    params.upstreamP95Ms > DEFAULT_FILLER_CONC_CAP_MAX_P95_MS
  ) {
    return inactive("long_tail_p95_elevated");
  }

  // R18 tier2: only on strong safety evidence (production 2026-12-31:
  // split15=0.051 sr=0.9992 p95=70.6s req39). Any line broken -> tier1.
  // R21: cap2 completion rate is ~2.5 req/min and the in-memory 15m window
  // resets on every deploy, so 30 requests was rarely reachable in
  // production (tier stuck at 1, tier2_insufficient_requests). 20 requests
  // with sr>=0.999 + split<=0.06 + p95<=75s is still strong evidence.
  const tier2BlockedReason = conc3
    ? conc3DegradedReason
    : !cfg.concCapBoostTier2Enabled
    ? "tier2_disabled"
    : params.requests15m < 20
      ? "tier2_insufficient_requests"
      : typeof params.splitRate15m !== "number" || params.splitRate15m > 0.06
        ? "tier2_split_rate"
        : typeof params.successRate !== "number" || params.successRate < 0.999
          ? "tier2_success_rate"
          : typeof params.upstreamP95Ms !== "number" ||
              params.upstreamP95Ms > cfg.boostTier2P95GateMs
            ? "tier2_p95"
            : null;
  const tier2 = tier2BlockedReason === null;
  const nextBackfill = Math.min(
    20,
    cfg.backfillBatchSize + cfg.concCapBackfillBoostItems + (tier2 ? 2 : 0),
  );
  const nextDeep = Math.min(
    20,
    cfg.deepAnalysisBatchSize + cfg.concCapDeepBoostItems + (tier2 ? 1 : 0),
  );
  const nextDupGroups = Math.min(
    20,
    cfg.duplicateGroupBatchSize + cfg.concCapDupBoostGroups + (tier2 ? 2 : 0),
  );
  const nextDupMaxItems = Math.min(
    72,
    cfg.dupMaxItemsPerBatch + cfg.concCapDupBoostGroups * 4 + (tier2 ? 8 : 0),
  );
  const nextDescMaxChars = Math.max(
    cfg.descMaxChars,
    cfg.concCapDescMaxChars + (tier2 ? 150 : 0),
  );
  const nextOutputWeightBudget = Math.min(
    13_800,
    Math.max(cfg.batchOutputWeightBudget, tier2 ? 13_800 : 13_600),
  );
  const backfillPreSplitTargetMax = Math.max(
    cfg.backfillPreSplitTargetMs,
    cfg.longTailPreSplitTargetMs - 3_000,
  );
  const nextBackfillPreSplitTargetMs = Math.min(
    backfillPreSplitTargetMax,
    cfg.backfillPreSplitTargetMs + 6_000,
  );
  const nextBackfillOutputTarget = Math.min(
    9_200,
    cfg.backfillPredictedOutputTokenTarget + 1_200,
  );
  const reason = conc3
    ? conc3DegradedReason
      ? "conc3_degraded_tier1"
      : "conc3_clean_boost"
    : params.learnedConcurrencyCap !== null &&
        params.learnedConcurrencyCap <= 2
      ? "learned_concurrency_cap_2"
      : "effective_bg_concurrency_2";

  return {
    enabled: true,
    batchBoostActive: true,
    boostTier: tier2 ? 2 : 1,
    tier2BlockedReason,
    reason,
    blockedReason: null,
    effectiveBgConcurrency: params.effectiveBgConcurrency,
    learnedConcurrencyCap: params.learnedConcurrencyCap,
    appliedBoosts: {
      backfillItemsDelta: Math.max(0, nextBackfill - cfg.backfillBatchSize),
      deepItemsDelta: Math.max(0, nextDeep - cfg.deepAnalysisBatchSize),
      dupGroupsDelta: Math.max(0, nextDupGroups - cfg.duplicateGroupBatchSize),
      dupMaxItemsDelta: Math.max(0, nextDupMaxItems - cfg.dupMaxItemsPerBatch),
      descMaxChars: nextDescMaxChars,
      dupSnippetMaxChars: cfg.richInputContextEnabled
        ? DEFAULT_FILLER_CONC_CAP_DUP_SNIPPET_MAX_CHARS
        : 180,
      backfillPreSplitTargetDeltaMs: Math.max(
        0,
        nextBackfillPreSplitTargetMs - cfg.backfillPreSplitTargetMs,
      ),
      backfillOutputTargetDeltaTokens: Math.max(
        0,
        nextBackfillOutputTarget - cfg.backfillPredictedOutputTokenTarget,
      ),
      outputWeightBudget: nextOutputWeightBudget,
    },
    effectiveBatchSizes: {
      backfill: nextBackfill,
      deep_analysis: nextDeep,
      duplicate_detection: nextDupGroups,
      dupMaxItemsPerBatch: nextDupMaxItems,
    },
    safetyObserved,
  };
}

export function applyConcurrencyCapBatchBoostToConfig(
  cfg: FillerConfig,
  decision: ConcurrencyCapBatchBoostDecision,
): FillerConfig {
  if (!decision.batchBoostActive) {
    return cfg.batchBoostActive ? { ...cfg, batchBoostActive: false } : cfg;
  }
  const b = decision.appliedBoosts;
  const mediumBackfillDelta = Math.min(2, b.backfillItemsDelta);
  const mediumDeepDelta = Math.min(2, b.deepItemsDelta);
  return {
    ...cfg,
    batchBoostActive: true,
    backfillBatchSize: decision.effectiveBatchSizes.backfill,
    shortBatchMax: Math.min(20, cfg.shortBatchMax + b.backfillItemsDelta),
    mediumBatchMax: Math.min(16, cfg.mediumBatchMax + mediumBackfillDelta),
    deepAnalysisBatchSize: decision.effectiveBatchSizes.deep_analysis,
    deepShortBatchMax: Math.min(20, cfg.deepShortBatchMax + b.deepItemsDelta),
    deepMediumBatchMax: Math.min(16, cfg.deepMediumBatchMax + mediumDeepDelta),
    duplicateGroupBatchSize: decision.effectiveBatchSizes.duplicate_detection,
    dupMaxItemsPerBatch: decision.effectiveBatchSizes.dupMaxItemsPerBatch,
    descMaxChars: b.descMaxChars,
    batchOutputWeightBudget: b.outputWeightBudget,
    backfillPreSplitTargetMs:
      cfg.backfillPreSplitTargetMs + b.backfillPreSplitTargetDeltaMs,
    backfillPredictedOutputTokenTarget:
      cfg.backfillPredictedOutputTokenTarget +
      b.backfillOutputTargetDeltaTokens,
    // Keep anti-resonance stagger alive ([0, -1]) without shaving -2 items on 2-slot mode.
    batchStaggerSizeDelta: Math.min(cfg.batchStaggerSizeDelta, 1),
  };
}

export type SustainedGuardDegradeReason =
  | "rate_below_threshold"
  | "util_below_threshold"
  | "tok_req_below_threshold";

export type SustainedGuardDecision = {
  enabled: boolean;
  status:
    | "disabled"
    | "insufficient_window"
    | "healthy"
    | "watching"
    | "degraded_boosting"
    | "degraded_blocked_by_safety";
  alert: boolean;
  boostActive: boolean;
  reasons: SustainedGuardDegradeReason[];
  belowThresholdSeconds: number;
  degradeDurationTargetSeconds: number;
  blockedReason: string | null;
  backfillPreSplitTargetBoostMs: number;
  backfillOutputTargetBoostTokens: number;
  deepShortCapBoostItems: number;
  appliedActions: string[];
  thresholds: {
    minRatePerDay: number;
    minUtilRatio: number;
    minTokPerReq: number;
    degradeDurationMs: number;
  };
  observed: {
    ratePerDay: number | null;
    utilRatio60m: number | null;
    avgTokPerReq60m: number | null;
    windowActualSeconds: number;
    splitRate60m: number | null;
    successRate: number | null;
    recent429Count: number;
  };
};

/**
 * R15: Pure evaluator for the 60-minute sustained throughput guard.
 * Monitors true 60m rate / util / tok/req and, ONLY when sustained below
 * threshold for `degradeDurationMs` (default 30m) AND all safety invariants
 * hold (normal quota, 0 recent 429s, splitRate < 0.08, successRate >= 0.99),
 * authorizes bounded adaptive nudges (gentle backfill pre-split relaxation +
 * deep short batch +2) while emitting an alert field for operators.
 */
export function evaluateSustainedThroughputGuard(params: {
  enabled: boolean;
  nowMs: number;
  sustainedBelowSinceMs: number | null;
  quotaState: GatewayQuotaState;
  windowActualSeconds: number;
  ratePerDay: number | null;
  utilRatio60m: number | null;
  avgTokPerReq60m: number | null;
  splitRate60m: number | null;
  successRate: number | null;
  recent429Count: number;
  hasPendingWork: boolean;
  minRatePerDay: number;
  minUtilRatio: number;
  minTokPerReq: number;
  degradeDurationMs: number;
}): {
  decision: SustainedGuardDecision;
  nextSustainedBelowSinceMs: number | null;
} {
  const degradeDurationMs = Math.max(60_000, Math.floor(params.degradeDurationMs));
  const thresholds = {
    minRatePerDay: Math.max(1_000_000, Math.floor(params.minRatePerDay)),
    minUtilRatio: Math.max(0.1, Math.min(0.98, params.minUtilRatio)),
    minTokPerReq: Math.max(2_000, Math.floor(params.minTokPerReq)),
    degradeDurationMs,
  };
  const observed = {
    ratePerDay: params.ratePerDay,
    utilRatio60m: params.utilRatio60m,
    avgTokPerReq60m: params.avgTokPerReq60m,
    windowActualSeconds: Number(Math.max(0, params.windowActualSeconds).toFixed(1)),
    splitRate60m: params.splitRate60m,
    successRate: params.successRate,
    recent429Count: Math.max(0, Math.floor(params.recent429Count)),
  };
  const makeBase = (
    overrides: Partial<SustainedGuardDecision>,
  ): SustainedGuardDecision => ({
    enabled: params.enabled,
    status: "healthy",
    alert: false,
    boostActive: false,
    reasons: [],
    belowThresholdSeconds: 0,
    degradeDurationTargetSeconds: Math.round(degradeDurationMs / 1_000),
    blockedReason: null,
    backfillPreSplitTargetBoostMs: 0,
    backfillOutputTargetBoostTokens: 0,
    deepShortCapBoostItems: 0,
    appliedActions: [],
    thresholds,
    observed,
    ...overrides,
  });

  if (!params.enabled) {
    return {
      decision: makeBase({ status: "disabled" }),
      nextSustainedBelowSinceMs: null,
    };
  }
  if (!params.hasPendingWork) {
    return {
      decision: makeBase({
        status: "healthy",
        blockedReason: "no_pending_work",
      }),
      nextSustainedBelowSinceMs: null,
    };
  }
  // Require at least 5 minutes of actual data so deploy cold start never false-alarms.
  if (params.windowActualSeconds < 300 && params.ratePerDay === null) {
    return {
      decision: makeBase({ status: "insufficient_window" }),
      nextSustainedBelowSinceMs: params.sustainedBelowSinceMs,
    };
  }

  const reasons: SustainedGuardDegradeReason[] = [];
  if (
    typeof params.ratePerDay === "number" &&
    Number.isFinite(params.ratePerDay) &&
    params.ratePerDay < thresholds.minRatePerDay
  ) {
    reasons.push("rate_below_threshold");
  }
  if (
    params.windowActualSeconds >= 300 &&
    typeof params.utilRatio60m === "number" &&
    Number.isFinite(params.utilRatio60m) &&
    params.utilRatio60m < thresholds.minUtilRatio
  ) {
    reasons.push("util_below_threshold");
  }
  if (
    typeof params.avgTokPerReq60m === "number" &&
    Number.isFinite(params.avgTokPerReq60m) &&
    params.avgTokPerReq60m < thresholds.minTokPerReq
  ) {
    reasons.push("tok_req_below_threshold");
  }

  if (reasons.length === 0) {
    return {
      decision: makeBase({ status: "healthy" }),
      nextSustainedBelowSinceMs: null,
    };
  }

  const sinceMs = params.sustainedBelowSinceMs ?? params.nowMs;
  const elapsedMs = Math.max(0, params.nowMs - sinceMs);
  const belowThresholdSeconds = Math.round(elapsedMs / 1_000);
  if (elapsedMs < degradeDurationMs) {
    return {
      decision: makeBase({
        status: "watching",
        reasons,
        belowThresholdSeconds,
      }),
      nextSustainedBelowSinceMs: sinceMs,
    };
  }

  // Sustained >= degradeDurationMs: verify strict safety guardrails before boosting.
  let blockedReason: string | null = null;
  if (params.quotaState !== "normal") {
    blockedReason = `quota_${params.quotaState}`;
  } else if (observed.recent429Count > 1) {
    // R21: a single recent 429 is routine at cap2 (several per day) and
    // permanently blocked the sustained boost; sr/split guardrails below
    // still apply. Two or more recent 429s still block.
    blockedReason = "recent_429_active";
  } else if (
    typeof params.successRate === "number" &&
    params.successRate < 0.99
  ) {
    blockedReason = "success_rate_below_0_99";
  } else if (
    typeof params.splitRate60m === "number" &&
    params.splitRate60m >= 0.08
  ) {
    blockedReason = "split_rate_elevated";
  }

  if (blockedReason) {
    return {
      decision: makeBase({
        status: "degraded_blocked_by_safety",
        alert: true,
        boostActive: false,
        reasons,
        belowThresholdSeconds,
        blockedReason,
      }),
      nextSustainedBelowSinceMs: sinceMs,
    };
  }

  const appliedActions: string[] = [];
  let backfillPreSplitTargetBoostMs = 0;
  let backfillOutputTargetBoostTokens = 0;
  let deepShortCapBoostItems = 0;
  if (
    reasons.includes("tok_req_below_threshold") ||
    reasons.includes("rate_below_threshold")
  ) {
    backfillPreSplitTargetBoostMs = 8_000;
    backfillOutputTargetBoostTokens = 800;
    appliedActions.push("relax_backfill_presplit_+8s_+800out");
    deepShortCapBoostItems = 2;
    appliedActions.push("raise_deep_short_cap_+2");
  } else if (reasons.includes("util_below_threshold")) {
    deepShortCapBoostItems = 2;
    appliedActions.push("raise_deep_short_cap_+2");
  }

  return {
    decision: makeBase({
      status: "degraded_boosting",
      alert: true,
      boostActive: true,
      reasons,
      belowThresholdSeconds,
      backfillPreSplitTargetBoostMs,
      backfillOutputTargetBoostTokens,
      deepShortCapBoostItems,
      appliedActions,
    }),
    nextSustainedBelowSinceMs: sinceMs,
  };
}

export type FillerDispatchGateReason =
  | "ok"
  | "disabled"
  | "cooldown_active"
  | "slot_queue_full"
  | "queue_wait_budget_exceeded";

export type FillerDispatchGateDecision = {
  allowed: boolean;
  reason: FillerDispatchGateReason;
  liveEffectiveBg: number;
  maxInFlightAndQueued: number;
  currentInFlight: number;
  currentQueued: number;
  externalActive: number;
  estimatedQueueWaitMs: number;
  maxEstQueueWaitMs: number;
  // R42 pacing-aware gate observability
  pacingIntervalMs: number;
  pacingBound: boolean;
};

/**
 * R14: Evaluates whether a new filler cycle/batch may enter dispatch without
 * oversubscribing live MegaSeek slots or exceeding the queue wait budget.
 * Keeps `inFlight + queued <= liveEffectiveBg + queueBuffer` (default +1 ready
 * batch for 0ms handoff) and defers early when estimated wait exceeds budget.
 */
export function evaluateFillerDispatchGate(params: {
  enabled: boolean;
  cooldownActive: boolean;
  liveEffectiveBg: number;
  activeDispatchCount: number;
  externalActive: number;
  queuedWaiters: number;
  queueBuffer: number;
  avgServiceMs: number;
  maxEstQueueWaitMs: number;
  // R42: TPM pacing smooth-spacing interval; when it exceeds the
  // per-slot service interval, pacing — not concurrency — is the binding
  // constraint and queued batches wait spacing x position in the gateway.
  pacingIntervalMs?: number;
}): FillerDispatchGateDecision {
  const liveEffectiveBg = Math.max(1, Math.floor(params.liveEffectiveBg));
  const pacingIntervalMs =
    Number.isFinite(params.pacingIntervalMs) && (params.pacingIntervalMs ?? 0) > 0
      ? Math.round(params.pacingIntervalMs!)
      : 0;
  const avgServiceForPacing =
    Number.isFinite(params.avgServiceMs) && params.avgServiceMs > 0
      ? params.avgServiceMs
      : 50_000;
  const pacingBound = pacingIntervalMs > avgServiceForPacing / liveEffectiveBg;
  // R42: production 2027-01-01 budget floor 30k -> spacing ~30s vs
  // service/effBg ~15-19s; gate kept effBg+1 batches queued in the
  // gateway, p95 queue wait 149s, queue timeouts 9/33, split15 0.19.
  // When pacing-bound the ready-batch buffer only burns queue deadline:
  // drop it to 0 (defer at filler level instead of splitting in gateway).
  const queueBuffer = pacingBound
    ? 0
    : Math.max(0, Math.min(4, Math.floor(params.queueBuffer)));
  const activeDispatchCount = Math.max(0, Math.floor(params.activeDispatchCount));
  const externalActive = Math.max(0, Math.floor(params.externalActive));
  const currentInFlight = activeDispatchCount + externalActive;
  const currentQueued = Math.max(0, Math.floor(params.queuedWaiters));
  // R43: buffer=0 was not enough. Production 2027-01-01: pacing interval
  // 30s, avg service ~35s, gate still dispatched effBg=3 batches into the
  // gateway; the 3rd waits ~2 spacings + rolling-TPM denials, p95 queue
  // wait 142s against the 150s budget, queue timeouts 5/15m, split15
  // peaked 0.107 and knocked boost to tier0 — while avg concurrency was
  // only 0.85 and throughput was spacing-bound, so the extra in-flight
  // batch bought nothing. When pacing-bound, cap in-flight+queued at
  // what the spacing can feed (ceil(service/interval), min 2): defer at
  // filler level instead of burning queue deadline in the gateway.
  // Rollback: AI_FILLER_DISPATCH_PACING_AWARE_GATE_ENABLED=false (the
  // caller then passes pacingIntervalMs=0, pacingBound=false).
  const pacingInFlightCap = pacingBound
    ? Math.max(2, Math.ceil(avgServiceForPacing / pacingIntervalMs))
    : liveEffectiveBg + queueBuffer;
  const maxInFlightAndQueued = Math.min(
    liveEffectiveBg + queueBuffer,
    pacingInFlightCap,
  );
  const maxEstQueueWaitMs = Math.max(5_000, Math.floor(params.maxEstQueueWaitMs));
  const avgServiceMs =
    Number.isFinite(params.avgServiceMs) && params.avgServiceMs > 0
      ? Math.round(params.avgServiceMs)
      : 50_000;

  const estimatedQueueWaitMs =
    currentInFlight < liveEffectiveBg && currentQueued === 0
      ? 0
      : Math.round(
          Math.max(1, currentInFlight - liveEffectiveBg + currentQueued + 1) *
            Math.max(avgServiceMs / liveEffectiveBg, pacingIntervalMs),
        );

  if (!params.enabled) {
    return {
      allowed: true,
      reason: "disabled",
      liveEffectiveBg,
      maxInFlightAndQueued,
      currentInFlight,
      currentQueued,
      externalActive,
      estimatedQueueWaitMs,
      maxEstQueueWaitMs,
      pacingIntervalMs,
      pacingBound,
    };
  }
  if (params.cooldownActive) {
    return {
      allowed: false,
      reason: "cooldown_active",
      liveEffectiveBg,
      maxInFlightAndQueued,
      currentInFlight,
      currentQueued,
      externalActive,
      estimatedQueueWaitMs,
      maxEstQueueWaitMs,
      pacingIntervalMs,
      pacingBound,
    };
  }
  if (currentInFlight + currentQueued >= maxInFlightAndQueued) {
    return {
      allowed: false,
      reason: "slot_queue_full",
      liveEffectiveBg,
      maxInFlightAndQueued,
      currentInFlight,
      currentQueued,
      externalActive,
      estimatedQueueWaitMs,
      maxEstQueueWaitMs,
      pacingIntervalMs,
      pacingBound,
    };
  }
  if (estimatedQueueWaitMs > maxEstQueueWaitMs) {
    return {
      allowed: false,
      reason: "queue_wait_budget_exceeded",
      liveEffectiveBg,
      maxInFlightAndQueued,
      currentInFlight,
      currentQueued,
      externalActive,
      estimatedQueueWaitMs,
      maxEstQueueWaitMs,
      pacingIntervalMs,
      pacingBound,
    };
  }
  return {
    allowed: true,
    reason: "ok",
    liveEffectiveBg,
    maxInFlightAndQueued,
    currentInFlight,
    currentQueued,
    externalActive,
    estimatedQueueWaitMs,
    maxEstQueueWaitMs,
    pacingIntervalMs,
    pacingBound,
  };
}

export type LatencyPercentileStats = {
  count: number;
  avg: number | null;
  p50: number | null;
  p90: number | null;
  p95: number | null;
  max: number | null;
  over90sCount: number;
  over120sCount: number;
  over90sRatio: number | null;
  over120sRatio: number | null;
};

/**
 * R13: Computes exact latency quantiles (p50/p90/p95/max) and >90s/>120s
 * long-tail counts for 15-minute observability.
 */
export function computeLatencyPercentiles(
  rawSamples: readonly number[],
): LatencyPercentileStats {
  const samples = rawSamples
    .filter((v) => typeof v === "number" && Number.isFinite(v) && v > 0)
    .sort((a, b) => a - b);
  const count = samples.length;
  if (count === 0) {
    return {
      count: 0,
      avg: null,
      p50: null,
      p90: null,
      p95: null,
      max: null,
      over90sCount: 0,
      over120sCount: 0,
      over90sRatio: null,
      over120sRatio: null,
    };
  }
  const sum = samples.reduce((acc, v) => acc + v, 0);
  const quantile = (q: number) =>
    Math.round(
      samples[Math.min(count - 1, Math.max(0, Math.ceil(count * q) - 1))]!,
    );
  let over90sCount = 0;
  let over120sCount = 0;
  for (const v of samples) {
    if (v >= 90_000) over90sCount += 1;
    if (v >= 120_000) over120sCount += 1;
  }
  return {
    count,
    avg: Math.round(sum / count),
    p50: quantile(0.5),
    p90: quantile(0.9),
    p95: quantile(0.95),
    max: Math.round(samples[count - 1]!),
    over90sCount,
    over120sCount,
    over90sRatio: Number((over90sCount / count).toFixed(4)),
    over120sRatio: Number((over120sCount / count).toFixed(4)),
  };
}

/**
 * R14: Predicts actual generated output tokens (reasoning + compact JSON) for
 * a batch prior to dispatch, blending live observed output tokens/item (75%)
 * with deterministic per-item baselines (25%). When `backfillTailCalibrated` is
 * enabled for backfill, uses production-calibrated output weights (~580-860
 * out tok/item observed on deepseek-v4.1-flash) so 12-14 item backfill batches
 * (~10k out tokens, 100-150s) are caught before dispatch instead of slipping
 * past the long-tail governor.
 */
export function estimateBatchExpectedOutputTokens(params: {
  kind: "backfill" | "deep_analysis" | "duplicate_detection";
  sizeBucket?: EnrichmentSizeBucket;
  riskTier?: "high" | "normal";
  itemCount: number;
  memberCount?: number;
  estimatedOutputTokens: number;
  observedOutputTokensPerItem?: number | null;
  backfillTailCalibrated?: boolean;
}): number {
  const items = Math.max(1, Math.floor(params.itemCount));
  const members =
    typeof params.memberCount === "number" && Number.isFinite(params.memberCount)
      ? Math.max(items, Math.floor(params.memberCount))
      : items;
  const outputCap = Math.max(512, Math.floor(params.estimatedOutputTokens));
  const riskFactor = params.riskTier === "high" ? 1.15 : 1;

  let deterministicTokens: number;
  if (params.kind === "duplicate_detection") {
    deterministicTokens = Math.min(
      outputCap,
      Math.ceil((900 + items * 160 + members * 60) * riskFactor),
    );
  } else if (params.kind === "backfill" && params.backfillTailCalibrated) {
    const perItemCalibrated =
      params.sizeBucket === "ultra_long"
        ? 1_200
        : params.sizeBucket === "long"
          ? 860
          : params.sizeBucket === "medium"
            ? 680
            : 580;
    deterministicTokens = Math.min(
      outputCap,
      Math.ceil((700 + items * perItemCalibrated) * riskFactor),
    );
  } else {
    const isDeep = params.kind === "deep_analysis";
    const perItemActual =
      params.sizeBucket === "ultra_long"
        ? isDeep
          ? 950
          : 850
        : params.sizeBucket === "long"
          ? isDeep
            ? 480
            : 430
          : params.sizeBucket === "medium"
            ? isDeep
              ? 340
              : 300
            : isDeep
              ? 290
              : 250;
    deterministicTokens = Math.min(
      outputCap,
      900 + items * perItemActual,
    );
  }

  if (
    typeof params.observedOutputTokensPerItem === "number" &&
    Number.isFinite(params.observedOutputTokensPerItem) &&
    params.observedOutputTokensPerItem > 0
  ) {
    const observedTokens = Math.min(
      outputCap,
      Math.round(params.observedOutputTokensPerItem * items),
    );
    return Math.round(observedTokens * 0.75 + deterministicTokens * 0.25);
  }
  return deterministicTokens;
}

/**
 * R13/R14: Estimates upstream LLM execution duration for a batch prior to dispatch
 * using deterministic prefill + decode timing blended with live observed
 * upstream ms/item for that kind/bucket when available.
 */
export function estimateBatchLlmDurationMs(params: {
  kind: "backfill" | "deep_analysis" | "duplicate_detection";
  sizeBucket?: EnrichmentSizeBucket;
  riskTier?: "high" | "normal";
  itemCount: number;
  memberCount?: number;
  totalInputChars: number;
  estimatedOutputTokens: number;
  observedUpstreamMsPerItem?: number | null;
  observedOutputTokensPerItem?: number | null;
  backfillTailCalibrated?: boolean;
}): number {
  const items = Math.max(1, Math.floor(params.itemCount));
  const chars = Math.max(1, Math.floor(params.totalInputChars));
  const prefillMs = 4_000 + Math.ceil(chars * 0.4);
  const calibratedBackfill =
    params.kind === "backfill" && Boolean(params.backfillTailCalibrated);
  const effectiveTokPerSec =
    params.kind === "deep_analysis"
      ? 54
      : params.kind === "duplicate_detection"
        ? 58
        : calibratedBackfill
          ? 105
          : 60;
  const riskFactor = params.riskTier === "high" ? 1.18 : 1;

  const expectedGeneratedTokens = estimateBatchExpectedOutputTokens({
    kind: params.kind,
    sizeBucket: params.sizeBucket,
    riskTier: params.riskTier,
    itemCount: items,
    memberCount: params.memberCount,
    estimatedOutputTokens: params.estimatedOutputTokens,
    observedOutputTokensPerItem: params.observedOutputTokensPerItem,
    backfillTailCalibrated: calibratedBackfill,
  });
  const decodeMs = Math.ceil(
    (expectedGeneratedTokens / effectiveTokPerSec) *
      1_000 *
      (calibratedBackfill ? 1 : riskFactor),
  );
  const deterministicMs = prefillMs + decodeMs;

  if (
    typeof params.observedUpstreamMsPerItem === "number" &&
    Number.isFinite(params.observedUpstreamMsPerItem) &&
    params.observedUpstreamMsPerItem > 0
  ) {
    const observedMs = Math.ceil(params.observedUpstreamMsPerItem * items);
    return Math.round(observedMs * 0.75 + deterministicMs * 0.25);
  }
  return deterministicMs;
}

export function buildBatchSizeStaggerPattern(
  delta: number,
  maxItems: number,
): number[] {
  const safeDelta = Math.max(0, Math.min(4, Math.floor(delta)));
  if (safeDelta <= 0 || maxItems < 6) return [];
  if (safeDelta === 1 || maxItems < 8) return [0, -1];
  const mid = Math.max(1, Math.floor(safeDelta / 2));
  return [0, -safeDelta, -mid];
}

export function computeStaggeredTargetMs(
  baseTargetMs: number,
  slotIndex: number,
  jitterMs: number,
  bounds?: { minMs?: number; maxMs?: number },
): number {
  const safeJitter = Math.max(0, Math.floor(jitterMs));
  if (safeJitter <= 0) return baseTargetMs;
  const phase = [0, -safeJitter, safeJitter][Math.abs(Math.floor(slotIndex)) % 3] ?? 0;
  const minMs = bounds?.minMs ?? 35_000;
  const maxMs = bounds?.maxMs ?? 150_000;
  return Math.max(minMs, Math.min(maxMs, Math.round(baseTargetMs + phase)));
}

/**
 * R13/R14/R16: Proactively splits a batch predicted to exceed duration OR output
 * token targets into sub-chunks BEFORE dispatch (preventing 120s+ stalls,
 * queue-wait cascade, and slot-hogging long tails). When `staggerChunks` is
 * enabled (R16), applies zero-sum asymmetric chunk sizing (e.g. 14->[8,6],
 * 15->[6,5,4]) so concurrent slots finish staggered rather than in lockstep.
 */
export function planProactiveLongTailChunks<T>(
  entries: readonly T[],
  params: {
    enabled: boolean;
    estimatedDurationMs: number;
    targetMs: number;
    predictedOutputTokens?: number;
    outputTokenTarget?: number;
    minChunkSize?: number;
    maxChunks?: number;
    staggerChunks?: boolean;
  },
): {
  chunks: T[][];
  preSplit: boolean;
  preSplitReason: "none" | "duration" | "output_tokens" | "both";
  staggered?: boolean;
} {
  const minChunkSize = Math.max(2, Math.floor(params.minChunkSize ?? 4));
  const maxChunks = Math.max(2, Math.min(4, Math.floor(params.maxChunks ?? 3)));
  const exceedsDuration = params.estimatedDurationMs > params.targetMs;
  const hasOutputTarget =
    typeof params.outputTokenTarget === "number" &&
    Number.isFinite(params.outputTokenTarget) &&
    params.outputTokenTarget > 0 &&
    typeof params.predictedOutputTokens === "number" &&
    Number.isFinite(params.predictedOutputTokens);
  const exceedsOutput =
    hasOutputTarget && params.predictedOutputTokens! > params.outputTokenTarget!;

  if (
    !params.enabled ||
    entries.length <= minChunkSize ||
    (!exceedsDuration && !exceedsOutput)
  ) {
    return { chunks: [[...entries]], preSplit: false, preSplitReason: "none" };
  }
  const idealDurationTarget = Math.max(30_000, Math.floor(params.targetMs * 0.85));
  const durationRatio = exceedsDuration
    ? params.estimatedDurationMs / idealDurationTarget
    : 1;
  const idealOutputTarget = hasOutputTarget
    ? Math.max(1_500, Math.floor(params.outputTokenTarget! * 0.88))
    : 0;
  const outputRatio =
    exceedsOutput && idealOutputTarget > 0
      ? params.predictedOutputTokens! / idealOutputTarget
      : 1;
  const desiredChunks = Math.min(
    maxChunks,
    Math.max(2, Math.ceil(Math.max(durationRatio, outputRatio))),
  );
  const feasibleChunks = Math.min(
    desiredChunks,
    Math.floor(entries.length / minChunkSize),
  );
  if (feasibleChunks < 2) {
    return { chunks: [[...entries]], preSplit: false, preSplitReason: "none" };
  }
  const baseSize = Math.floor(entries.length / feasibleChunks);
  const remainder = entries.length % feasibleChunks;
  const sizes: number[] = [];
  for (let i = 0; i < feasibleChunks; i += 1) {
    sizes.push(baseSize + (i < remainder ? 1 : 0));
  }
  let staggered = false;
  if (
    params.staggerChunks &&
    sizes.length >= 2 &&
    sizes[sizes.length - 1]! - 1 >= minChunkSize
  ) {
    sizes[0] = sizes[0]! + 1;
    sizes[sizes.length - 1] = sizes[sizes.length - 1]! - 1;
    staggered = true;
  }
  const chunks: T[][] = [];
  let offset = 0;
  for (const size of sizes) {
    chunks.push(entries.slice(offset, offset + size));
    offset += size;
  }
  const preSplitReason =
    exceedsDuration && exceedsOutput
      ? "both"
      : exceedsOutput
        ? "output_tokens"
        : "duration";
  return {
    chunks,
    preSplit: true,
    preSplitReason,
    ...(staggered ? { staggered: true } : {}),
  };
}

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
  mode: "backfill" | "deep_analysis" = "backfill",
  boostMode = false,
): number {
  const isDeep = mode === "deep_analysis";
  // R15/R16b: Calibrated output token weights against production telemetry
  // (12-item deep batches finished in ~30.7s with ~4.2k output tokens vs
  // 16,384 cap). When effBg=2 batch compensation (`boostMode`) is active and
  // all health gates pass (splitRate<0.08, sr>=0.99, p95<=125s), allow
  // backfill short=16/medium=14 and deep short=19/medium=14 while keeping
  // long/ultra_long conservative and staying strictly inside 16,384 output budget.
  const base =
    richness === "compact"
      ? bucket === "short"
        ? isDeep
          ? boostMode
            ? 560
            : 640
          : boostMode
            ? 620
            : 680
        : bucket === "medium"
          ? isDeep
            ? boostMode
              ? 740
              : 820
            : boostMode
              ? 780
              : 840
          : bucket === "long"
            ? isDeep
              ? 1_220
              : 1_250
            : isDeep
              ? 2_000
              : 2_000
      : bucket === "short"
        ? isDeep
          ? boostMode
            ? 660
            : 760
          : boostMode
            ? 760
            : 880
        : bucket === "medium"
          ? isDeep
            ? boostMode
              ? 880
              : 980
            : boostMode
              ? 900
              : 1_020
          : bucket === "long"
            ? isDeep
              ? 1_480
              : 1_540
            : isDeep
              ? 2_600
              : 2_600;
  const riskMultiplier =
    riskTier === "high" ? (richness === "compact" ? 1.2 : 1.25) : 1;
  return Math.ceil(base * riskMultiplier);
}

/**
 * R12/R15/R16b: Reverse-derives the maximum safe item count per (mode, sizeBucket, riskTier)
 * from the MegaSeek 16,384 output token ceiling (shared by DeepSeek reasoning +
 * structured JSON output). Calibrated separately for backfill vs deep_analysis so
 * short batches stay cleanly below 16,384 without artificial under-packing on deep.
 */
export function deriveEnrichmentBucketCapFromOutputBudget(params: {
  mode: "backfill" | "deep_analysis";
  sizeBucket: EnrichmentSizeBucket;
  riskTier: "high" | "normal";
  outputTokenBudget?: number;
  richness?: FillerOutputRichness;
  boostMode?: boolean;
}): {
  maxItems: number;
  usableOutputBudget: number;
  baseReasoningOverhead: number;
  perItemEstimatedTokens: number;
} {
  const budget = Math.max(
    4_096,
    Math.min(
      MEGASEEK_MAX_OUTPUT_TOKENS,
      Math.floor(params.outputTokenBudget ?? DEFAULT_FILLER_OUTPUT_TOKEN_BUDGET),
    ),
  );
  const safetyHeadroom = Math.ceil(budget * 0.1);
  const baseReasoningOverhead = params.boostMode ? 2_000 : 2_400;
  const usableOutputBudget = Math.max(
    2_048,
    budget - safetyHeadroom - baseReasoningOverhead,
  );
  const perItemEstimatedTokens = estimateEnrichmentOutputWeight(
    params.sizeBucket,
    params.riskTier,
    params.richness ?? DEFAULT_FILLER_OUTPUT_RICHNESS,
    params.mode,
    Boolean(params.boostMode),
  );
  const maxItems = Math.max(
    1,
    Math.floor(usableOutputBudget / Math.max(1, perItemEstimatedTokens)),
  );
  return {
    maxItems,
    usableOutputBudget,
    baseReasoningOverhead,
    perItemEstimatedTokens,
  };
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
  limits: {
    maxItems: number;
    maxChars: number;
    maxWeight: number;
    sizeStaggerOffsets?: readonly number[];
    minTailSize?: number;
  },
): T[][] {
  const maxItems = Math.max(1, Math.floor(limits.maxItems));
  const maxChars = Math.max(1, Math.floor(limits.maxChars));
  const maxWeight = Math.max(1, Math.floor(limits.maxWeight));
  const staggerOffsets = limits.sizeStaggerOffsets ?? [];
  const minTailSize = Math.max(2, Math.floor(limits.minTailSize ?? 4));
  const minStaggeredItems = Math.max(minTailSize, Math.floor(maxItems * 0.7));
  const resolveBatchMaxItems = (batchIndex: number, remainingCount: number) => {
    if (staggerOffsets.length === 0 || remainingCount <= maxItems) {
      return maxItems;
    }
    const rawOffset = staggerOffsets[batchIndex % staggerOffsets.length] ?? 0;
    if (rawOffset >= 0) return maxItems;
    const adjusted = Math.max(minStaggeredItems, maxItems + Math.floor(rawOffset));
    if (adjusted >= maxItems) return maxItems;
    // Never shave a batch if doing so would strand a tiny <minTailSize leftover.
    if (remainingCount - adjusted < minTailSize) return maxItems;
    return adjusted;
  };
  const batches: T[][] = [];
  let current: T[] = [];
  let currentChars = 0;
  let currentWeight = 0;
  let currentMaxItems = resolveBatchMaxItems(0, entries.length);

  for (let idx = 0; idx < entries.length; idx += 1) {
    const entry = entries[idx]!;
    const m = measure(entry);
    const chars = Math.max(1, Math.ceil(m.chars));
    const weight = Math.max(1, Math.ceil(m.weight));
    if (
      current.length > 0 &&
      (current.length >= currentMaxItems ||
        currentChars + chars > maxChars ||
        currentWeight + weight > maxWeight)
    ) {
      batches.push(current);
      current = [];
      currentChars = 0;
      currentWeight = 0;
      currentMaxItems = resolveBatchMaxItems(
        batches.length,
        entries.length - idx,
      );
    }
    current.push(entry);
    currentChars += chars;
    currentWeight += weight;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

export function bucketMaxItemsForEnrichment(params: {
  mode?: "backfill" | "deep_analysis";
  sizeBucket: EnrichmentSizeBucket;
  riskTier: "high" | "normal";
  effectiveBatchSize: number;
  configuredBatchSize: number;
  adaptiveBucketCap?: number;
  cfg: Pick<
    FillerConfig,
    "shortBatchMax" | "mediumBatchMax" | "longBatchMax" | "highRiskBatchMax"
  > &
    Partial<
      Pick<
        FillerConfig,
        | "deepShortBatchMax"
        | "deepMediumBatchMax"
        | "deepLongBatchMax"
        | "deepHighRiskBatchMax"
        | "outputBudgetSizingEnabled"
        | "outputTokenBudget"
        | "outputRichness"
        | "batchBoostActive"
      >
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
  const mode = params.mode ?? "backfill";
  const isDeep = mode === "deep_analysis";
  const modeShortMax = isDeep
    ? (cfg.deepShortBatchMax ?? cfg.shortBatchMax)
    : cfg.shortBatchMax;
  const modeMediumMax = isDeep
    ? (cfg.deepMediumBatchMax ?? cfg.mediumBatchMax)
    : cfg.mediumBatchMax;
  const modeLongMax = isDeep
    ? (cfg.deepLongBatchMax ?? cfg.longBatchMax)
    : cfg.longBatchMax;
  const modeHighRiskMax = isDeep
    ? (cfg.deepHighRiskBatchMax ?? cfg.highRiskBatchMax)
    : cfg.highRiskBatchMax;

  let resolved: number;
  if (sizeBucket === "ultra_long") {
    resolved = Math.max(
      1,
      Math.min(
        effectiveBatchSize,
        isDeep ? (riskTier === "high" ? 2 : 3) : riskTier === "high" ? 3 : 4,
      ),
    );
  } else if (riskTier === "high") {
    const cap =
      sizeBucket === "long"
        ? Math.min(modeLongMax, isDeep ? 4 : 5)
        : sizeBucket === "medium"
          ? Math.min(modeHighRiskMax, isDeep ? 7 : 8)
          : modeHighRiskMax;
    resolved = Math.max(1, Math.min(effectiveBatchSize, cap));
  } else if (sizeBucket === "long") {
    resolved = Math.max(1, Math.min(effectiveBatchSize, modeLongMax));
  } else if (sizeBucket === "medium") {
    resolved = Math.max(1, Math.min(effectiveBatchSize, modeMediumMax));
  } else if (
    effectiveBatchSize >= configuredBatchSize &&
    configuredBatchSize >= (isDeep ? 12 : 14)
  ) {
    // Short + normal: bounded by modeShortMax (backfill 14 / deep 12 by default)
    // when healthy at full configured batch size.
    resolved = Math.max(1, Math.min(modeShortMax, Math.max(effectiveBatchSize, modeShortMax)));
  } else {
    resolved = Math.max(1, Math.min(effectiveBatchSize, modeShortMax));
  }

  // R12: Enforce output-token-budget-derived ceiling when enabled (default true;
  // rollback via AI_FILLER_OUTPUT_BUDGET_SIZING_ENABLED=false).
  if (cfg.outputBudgetSizingEnabled) {
    const derived = deriveEnrichmentBucketCapFromOutputBudget({
      mode,
      sizeBucket,
      riskTier,
      outputTokenBudget: cfg.outputTokenBudget,
      richness: cfg.outputRichness,
      boostMode: Boolean(cfg.batchBoostActive),
    });
    resolved = Math.max(1, Math.min(resolved, derived.maxItems));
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
      DEFAULT_FILLER_BACKFILL_BATCH_SIZE,
      1,
      80,
    ),
    deepAnalysisBatchSize: envPositiveInt(
      env,
      "AI_FILLER_DEEP_ANALYSIS_BATCH_SIZE",
      DEFAULT_FILLER_DEEP_ANALYSIS_BATCH_SIZE,
      1,
      80,
    ),
    duplicateGroupBatchSize: envPositiveInt(
      env,
      "AI_FILLER_DUPLICATE_GROUP_BATCH_SIZE",
      DEFAULT_FILLER_DUPLICATE_GROUP_BATCH_SIZE,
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
      600_000,
    ),
    prefetchQueueDepth: envPositiveInt(
      env,
      "AI_FILLER_PREFETCH_QUEUE_DEPTH",
      DEFAULT_FILLER_PREFETCH_QUEUE_DEPTH,
      1,
      4,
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
    outputBudgetSizingEnabled: envFlag(
      env,
      "AI_FILLER_OUTPUT_BUDGET_SIZING_ENABLED",
      true,
    ),
    outputTokenBudget: envPositiveInt(
      env,
      "AI_FILLER_OUTPUT_TOKEN_BUDGET",
      DEFAULT_FILLER_OUTPUT_TOKEN_BUDGET,
      4_096,
      MEGASEEK_MAX_OUTPUT_TOKENS,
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
    deepShortBatchMax: envPositiveInt(
      env,
      "AI_FILLER_DEEP_SHORT_BATCH_MAX",
      DEFAULT_FILLER_DEEP_SHORT_BATCH_MAX,
      1,
      40,
    ),
    deepMediumBatchMax: envPositiveInt(
      env,
      "AI_FILLER_DEEP_MEDIUM_BATCH_MAX",
      DEFAULT_FILLER_DEEP_MEDIUM_BATCH_MAX,
      1,
      40,
    ),
    deepLongBatchMax: envPositiveInt(
      env,
      "AI_FILLER_DEEP_LONG_BATCH_MAX",
      DEFAULT_FILLER_DEEP_LONG_BATCH_MAX,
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
    deepHighRiskBatchMax: envPositiveInt(
      env,
      "AI_FILLER_DEEP_HIGH_RISK_BATCH_MAX",
      DEFAULT_FILLER_DEEP_HIGH_RISK_BATCH_MAX,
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
    emptyRetryOnceEnabled: envFlag(
      env,
      "AI_FILLER_EMPTY_RETRY_ONCE_ENABLED",
      true,
    ),
    emptyRetryDelayMs: envPositiveInt(
      env,
      "AI_FILLER_EMPTY_RETRY_DELAY_MS",
      DEFAULT_FILLER_EMPTY_RETRY_DELAY_MS,
      0,
      5_000,
    ),
    truncationHalfBatchDirect: envFlag(
      env,
      "AI_FILLER_TRUNCATION_HALF_BATCH_DIRECT",
      true,
    ),
    richInputContextEnabled: envFlag(
      env,
      "AI_FILLER_RICH_INPUT_CONTEXT_ENABLED",
      true,
    ),
    longTailGovernorEnabled: envFlag(
      env,
      "AI_FILLER_LONG_TAIL_GOVERNOR_ENABLED",
      true,
    ),
    longTailPreSplitTargetMs: envPositiveInt(
      env,
      "AI_FILLER_LONG_TAIL_PRE_SPLIT_TARGET_MS",
      DEFAULT_FILLER_LONG_TAIL_PRE_SPLIT_TARGET_MS,
      45_000,
      160_000,
    ),
    longTailSlowThresholdMs: envPositiveInt(
      env,
      "AI_FILLER_LONG_TAIL_SLOW_THRESHOLD_MS",
      DEFAULT_FILLER_LONG_TAIL_SLOW_THRESHOLD_MS,
      60_000,
      180_000,
    ),
    dispatchGateEnabled: envFlag(
      env,
      "AI_FILLER_DISPATCH_GATE_ENABLED",
      true,
    ),
    dispatchQueueBuffer: envPositiveInt(
      env,
      "AI_FILLER_DISPATCH_QUEUE_BUFFER",
      DEFAULT_FILLER_DISPATCH_QUEUE_BUFFER,
      0,
      4,
    ),
    dispatchMaxEstQueueWaitMs: envPositiveInt(
      env,
      "AI_FILLER_DISPATCH_MAX_EST_QUEUE_WAIT_MS",
      DEFAULT_FILLER_DISPATCH_MAX_EST_QUEUE_WAIT_MS,
      10_000,
      150_000,
    ),
    dispatchPacingAwareGateEnabled: envFlag(
      env,
      "AI_FILLER_DISPATCH_PACING_AWARE_GATE_ENABLED",
      true,
    ),
    backfillTailGovernorEnabled: envFlag(
      env,
      "AI_FILLER_BACKFILL_TAIL_GOVERNOR_ENABLED",
      true,
    ),
    backfillPreSplitTargetMs: envPositiveInt(
      env,
      "AI_FILLER_BACKFILL_PRE_SPLIT_TARGET_MS",
      DEFAULT_FILLER_BACKFILL_PRE_SPLIT_TARGET_MS,
      35_000,
      150_000,
    ),
    backfillPredictedOutputTokenTarget: envPositiveInt(
      env,
      "AI_FILLER_BACKFILL_PREDICTED_OUTPUT_TOKEN_TARGET",
      DEFAULT_FILLER_BACKFILL_PREDICTED_OUTPUT_TOKEN_TARGET,
      2_500,
      MEGASEEK_MAX_OUTPUT_TOKENS,
    ),
    prefetchAdvanceEnabled: envFlag(
      env,
      "AI_FILLER_PREFETCH_ADVANCE_ENABLED",
      true,
    ),
    startupWarmupPrefetchEnabled: envFlag(
      env,
      "AI_FILLER_STARTUP_WARMUP_PREFETCH_ENABLED",
      true,
    ),
    deferAlignEnabled: envFlag(env, "AI_FILLER_DEFER_ALIGN_ENABLED", true),
    deferAlignWaitMs: envPositiveInt(
      env,
      "AI_FILLER_DEFER_ALIGN_WAIT_MS",
      DEFAULT_FILLER_DEFER_ALIGN_WAIT_MS,
      250,
      15_000,
    ),
    deferAlignMaxWaiters: envPositiveInt(
      env,
      "AI_FILLER_DEFER_ALIGN_MAX_WAITERS",
      DEFAULT_FILLER_DEFER_ALIGN_MAX_WAITERS,
      1,
      4,
    ),
    sustainedGuardEnabled: envFlag(
      env,
      "AI_FILLER_SUSTAINED_GUARD_ENABLED",
      true,
    ),
    sustainedMinRatePerDay: envPositiveInt(
      env,
      "AI_FILLER_SUSTAINED_MIN_RATE_PER_DAY",
      DEFAULT_FILLER_SUSTAINED_MIN_RATE_PER_DAY,
      5_000_000,
      95_000_000,
    ),
    sustainedMinUtilRatio: (() => {
      const parsed = Number(env.AI_FILLER_SUSTAINED_MIN_UTIL_RATIO);
      if (!Number.isFinite(parsed)) return DEFAULT_FILLER_SUSTAINED_MIN_UTIL_RATIO;
      return Math.max(0.1, Math.min(0.98, parsed));
    })(),
    sustainedMinTokPerReq: envPositiveInt(
      env,
      "AI_FILLER_SUSTAINED_MIN_TOK_PER_REQ",
      DEFAULT_FILLER_SUSTAINED_MIN_TOK_PER_REQ,
      2_000,
      40_000,
    ),
    sustainedDegradeDurationMs: envPositiveInt(
      env,
      "AI_FILLER_SUSTAINED_DEGRADE_DURATION_MS",
      DEFAULT_FILLER_SUSTAINED_DEGRADE_DURATION_MS,
      60_000,
      3 * 60 * 60_000,
    ),
    batchStaggerEnabled: envFlag(
      env,
      "AI_FILLER_BATCH_STAGGER_ENABLED",
      true,
    ),
    batchStaggerSizeDelta: envPositiveInt(
      env,
      "AI_FILLER_BATCH_STAGGER_SIZE_DELTA",
      DEFAULT_FILLER_BATCH_STAGGER_SIZE_DELTA,
      0,
      4,
    ),
    batchStaggerTargetJitterMs: envPositiveInt(
      env,
      "AI_FILLER_BATCH_STAGGER_TARGET_JITTER_MS",
      DEFAULT_FILLER_BATCH_STAGGER_TARGET_JITTER_MS,
      0,
      20_000,
    ),
    concCapBatchBoostEnabled: envFlag(
      env,
      "AI_FILLER_CONC_CAP_BATCH_BOOST_ENABLED",
      true,
    ),
    concCapBackfillBoostItems: envPositiveInt(
      env,
      "AI_FILLER_CONC_CAP_BACKFILL_BOOST_ITEMS",
      DEFAULT_FILLER_CONC_CAP_BACKFILL_BOOST_ITEMS,
      0,
      4,
    ),
    concCapDeepBoostItems: envPositiveInt(
      env,
      "AI_FILLER_CONC_CAP_DEEP_BOOST_ITEMS",
      DEFAULT_FILLER_CONC_CAP_DEEP_BOOST_ITEMS,
      0,
      4,
    ),
    concCapDupBoostGroups: envPositiveInt(
      env,
      "AI_FILLER_CONC_CAP_DUP_BOOST_GROUPS",
      DEFAULT_FILLER_CONC_CAP_DUP_BOOST_GROUPS,
      0,
      6,
    ),
    concCapDescMaxChars: envPositiveInt(
      env,
      "AI_FILLER_CONC_CAP_DESC_MAX_CHARS",
      DEFAULT_FILLER_CONC_CAP_DESC_MAX_CHARS,
      900,
      2_000,
    ),
    concCapBoostTier2Enabled: envFlag(
      env,
      "AI_FILLER_CONC_CAP_BOOST_TIER2_ENABLED",
      true,
    ),
    conc3BoostEnabled: envFlag(env, "AI_FILLER_CONC3_BOOST_ENABLED", true),
    boostSrWindowEnabled: envFlag(
      env,
      "AI_FILLER_BOOST_SR_WINDOW_ENABLED",
      true,
    ),
    boostTier2P95GateMs: envPositiveInt(
      env,
      "AI_FILLER_BOOST_TIER2_P95_GATE_MS",
      90_000,
      60_000,
      110_000,
    ),
    conc3Tier2SrGatePermille: envPositiveInt(
      env,
      "AI_FILLER_CONC3_TIER2_SR_GATE_PERMILLE",
      990,
      900,
      999,
    ),
    deepRecheckEnabled: envFlag(
      env,
      "AI_FILLER_DEEP_RECHECK_ENABLED",
      false,
    ),
    deepRecheckMinAgeMs: envPositiveInt(
      env,
      "AI_FILLER_DEEP_RECHECK_MIN_AGE_MS",
      7 * 24 * 60 * 60 * 1000,
      24 * 60 * 60 * 1000,
      90 * 24 * 60 * 60 * 1000,
    ),
    ...(() => {
      const baseFailureCooldownMs = envPositiveInt(
        env,
        "AI_FILLER_FAILURE_COOLDOWN_MS",
        DEFAULT_FILLER_FAILURE_COOLDOWN_MS,
        60_000,
        48 * 60 * 60_000,
      );
      const tier1Ms = envPositiveInt(
        env,
        "AI_FILLER_POISON_TAIL_TIER1_COOLDOWN_MS",
        DEFAULT_FILLER_POISON_TAIL_TIER1_COOLDOWN_MS,
        baseFailureCooldownMs,
        30 * 24 * 60 * 60_000,
      );
      const tier2Ms = envPositiveInt(
        env,
        "AI_FILLER_POISON_TAIL_TIER2_COOLDOWN_MS",
        DEFAULT_FILLER_POISON_TAIL_TIER2_COOLDOWN_MS,
        tier1Ms,
        30 * 24 * 60 * 60_000,
      );
      return {
        poisonTailEnabled: envFlag(env, "AI_FILLER_POISON_TAIL_ENABLED", true),
        poisonTailTier1CooldownMs: tier1Ms,
        poisonTailTier2CooldownMs: tier2Ms,
        poisonRetryLoadShedEnabled: envFlag(
          env,
          "AI_FILLER_POISON_RETRY_LOAD_SHED_ENABLED",
          true,
        ),
        poisonRetryBatchMax: envPositiveInt(
          env,
          "AI_FILLER_POISON_RETRY_BATCH_MAX",
          DEFAULT_FILLER_POISON_RETRY_BATCH_MAX,
          1,
          4,
        ),
        poisonRetryDescMaxChars: envPositiveInt(
          env,
          "AI_FILLER_POISON_RETRY_DESC_MAX_CHARS",
          DEFAULT_FILLER_POISON_RETRY_DESC_MAX_CHARS,
          150,
          900,
        ),
      };
    })(),
  };
}

export type PoisonTailCooldownConfig = Pick<
  FillerConfig,
  | "failureCooldownMs"
  | "poisonTailEnabled"
  | "poisonTailTier1CooldownMs"
  | "poisonTailTier2CooldownMs"
>;

export type PoisonTailCooldownPlan = {
  failureCount: number;
  cooldownTier: 0 | 1 | 2;
  cooldownMs: number;
  nextRetryAt: string;
};

/**
 * Reads the persisted cooldownTier (0 | 1 | 2) from an ItemClassification
 * failure marker's JSON `result`. Legacy markers without metadata default to 0.
 */
export function readMarkerCooldownTier(result: unknown): 0 | 1 | 2 {
  if (!result || typeof result !== "object" || Array.isArray(result)) return 0;
  const raw = (result as { cooldownTier?: unknown }).cooldownTier;
  if (raw === 2) return 2;
  if (raw === 1) return 1;
  return 0;
}

/**
 * R57: stepped cooldown ladder keyed off cumulative ItemClassification failure
 * rows for (itemId, failureClassifierType):
 * - 1..2 failures (or poisonTailEnabled=false): base cooldown (6h, tier 0)
 * - 3 failures: tier1 cooldown (24h, tier 1)
 * - >=4 failures: tier2 cooldown (7d, tier 2 / parked)
 */
export function computePoisonTailCooldown(
  failureCount: number,
  now: Date,
  cfg: PoisonTailCooldownConfig,
): PoisonTailCooldownPlan {
  const safeCount = Math.max(1, Math.floor(failureCount));
  let cooldownTier: 0 | 1 | 2 = 0;
  let cooldownMs = cfg.failureCooldownMs;
  if (cfg.poisonTailEnabled) {
    const tier1Ms = Math.max(
      cfg.failureCooldownMs,
      cfg.poisonTailTier1CooldownMs,
    );
    const tier2Ms = Math.max(tier1Ms, cfg.poisonTailTier2CooldownMs);
    if (safeCount >= DEFAULT_FILLER_POISON_TAIL_PARK_THRESHOLD) {
      cooldownTier = 2;
      cooldownMs = tier2Ms;
    } else if (safeCount >= DEFAULT_FILLER_POISON_TAIL_ESCALATE_THRESHOLD) {
      cooldownTier = 1;
      cooldownMs = tier1Ms;
    }
  }
  return {
    failureCount: safeCount,
    cooldownTier,
    cooldownMs,
    nextRetryAt: new Date(now.getTime() + cooldownMs).toISOString(),
  };
}

/**
 * R57: candidate-query cooldown exclusion filter. Keeps the legacy base-window
 * `NOT.classifications.some` clause intact (covering legacy markers without
 * metadata and instant env rollback when poisonTailEnabled=false), and appends
 * indexed tiered cutoffs on `(itemId, createdAt)` + exact JSONB `cooldownTier`
 * equality (`1` -> 24h, `2` -> 7d) when poisonTailEnabled=true.
 */
export function fillerFailureCooldownExclusionWhere(
  failureClassifierType: string,
  now: Date,
  cfg: PoisonTailCooldownConfig,
): {
  NOT: Prisma.ItemWhereInput;
  AND?: Prisma.ItemWhereInput[];
} {
  const baseCutoff = new Date(now.getTime() - cfg.failureCooldownMs);
  const baseNot: Prisma.ItemWhereInput = {
    classifications: {
      some: {
        classifierType: failureClassifierType,
        createdAt: { gte: baseCutoff },
      },
    },
  };
  if (!cfg.poisonTailEnabled) {
    return { NOT: baseNot };
  }
  const tier1Ms = Math.max(
    cfg.failureCooldownMs,
    cfg.poisonTailTier1CooldownMs,
  );
  const tier2Ms = Math.max(tier1Ms, cfg.poisonTailTier2CooldownMs);
  const tier1Cutoff = new Date(now.getTime() - tier1Ms);
  const tier2Cutoff = new Date(now.getTime() - tier2Ms);
  return {
    NOT: baseNot,
    AND: [
      {
        NOT: {
          classifications: {
            some: {
              classifierType: failureClassifierType,
              createdAt: { gte: tier1Cutoff },
              result: { path: ["cooldownTier"], equals: 1 },
            },
          },
        },
      },
      {
        NOT: {
          classifications: {
            some: {
              classifierType: failureClassifierType,
              createdAt: { gte: tier2Cutoff },
              result: { path: ["cooldownTier"], equals: 2 },
            },
          },
        },
      },
    ],
  };
}

/**
 * Classifies a single uncompleted item's current cooldown state against the
 * exact same predicates used by `fillerFailureCooldownExclusionWhere`:
 * - "parked": suppressed by an active tier-2 (7d) marker (subset of cooling)
 * - "cooling": suppressed by an active tier-0 (6h) or tier-1 (24h) marker
 * - "actionable": eligible for candidate selection now
 */
export function classifyPoisonTailItemState(
  markers: ReadonlyArray<{ createdAt: Date; result?: unknown }>,
  now: Date,
  cfg: PoisonTailCooldownConfig,
): "actionable" | "cooling" | "parked" {
  const nowMs = now.getTime();
  const baseCutoffMs = nowMs - cfg.failureCooldownMs;
  const tier1Ms = Math.max(
    cfg.failureCooldownMs,
    cfg.poisonTailTier1CooldownMs,
  );
  const tier2Ms = Math.max(tier1Ms, cfg.poisonTailTier2CooldownMs);
  const tier1CutoffMs = nowMs - tier1Ms;
  const tier2CutoffMs = nowMs - tier2Ms;

  let isCooling = false;
  for (const marker of markers) {
    const createdMs = marker.createdAt.getTime();
    const tier = readMarkerCooldownTier(marker.result);
    if (cfg.poisonTailEnabled && tier === 2 && createdMs >= tier2CutoffMs) {
      return "parked";
    }
    if (cfg.poisonTailEnabled && tier === 1 && createdMs >= tier1CutoffMs) {
      isCooling = true;
      continue;
    }
    if (createdMs >= baseCutoffMs) {
      isCooling = true;
    }
  }
  return isCooling ? "cooling" : "actionable";
}

/**
 * R56: stale deep-analysis recheck candidates. An item qualifies only when
 * it has at least one deep classification older than the cutoff and none
 * newer than it (latest analysis is stale), and no recent failure row.
 * Public-items-only where is merged by the caller.
 */
export function deepRecheckClassificationWhere(
  cutoff: Date,
  failureClassifierType: string,
  failureCooldownCutoff: Date,
  poisonTail?: { now: Date; cfg: PoisonTailCooldownConfig },
): Prisma.ItemWhereInput {
  const cooldownExclusion = poisonTail
    ? fillerFailureCooldownExclusionWhere(
        failureClassifierType,
        poisonTail.now,
        poisonTail.cfg,
      )
    : {
        NOT: {
          classifications: {
            some: {
              classifierType: failureClassifierType,
              createdAt: { gte: failureCooldownCutoff },
            },
          },
        },
      };
  return {
    AND: [
      {
        classifications: {
          some: {
            classifierType: FILLER_CLASSIFIER_TYPES.deep_analysis,
            createdAt: { lt: cutoff },
          },
        },
      },
      {
        classifications: {
          none: {
            classifierType: FILLER_CLASSIFIER_TYPES.deep_analysis,
            createdAt: { gte: cutoff },
          },
        },
      },
      ...(cooldownExclusion.AND ?? []),
    ],
    NOT: cooldownExclusion.NOT,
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
  // R12: strictly public marketplace & catalog attributes (zero private data)
  shfLine?: string | null;
  shfReleaseChannel?: string | null;
  shfEdition?: string | null;
  shfRegion?: string | null;
  collectibleSeries?: string | null;
  bidCount?: number | null;
  auctionEndAt?: Date | string | null;
  imageCount?: number | null;
  listedAt?: Date | string | null;
  detectedAt?: Date | string | null;
  status?: string | null;
  product?: {
    canonicalName?: string | null;
    titleZh?: string | null;
    productLine?: string | null;
    modelNumber?: string | null;
    releaseYear?: number | null;
  } | null;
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

export type PeerComparableSample = {
  titleRaw: string;
  priceCurrentJpy: number;
  shippingFeeJpy?: number | null;
  conditionGrade?: string;
  status?: string;
  listingType?: string;
  platform?: string;
};

export type PeerMarketContext = {
  summary: PeerPriceSummary;
  activePeerCount: number;
  soldPeerCount: number;
  discountVsMedianPct: number | null;
  priceBandPosition:
    | "below_p25"
    | "p25_to_median"
    | "median_to_p75"
    | "above_p75";
  comparablePeers: PeerComparableSample[];
};

export type ItemPriceHistoryPointRow = {
  itemId: string;
  priceCurrent: number;
  shippingFee?: number | null;
  bidCount?: number | null;
  observedAt: Date | string;
};

export type ItemPriceHistorySummary = {
  observationCount: number;
  firstPriceJpy: number;
  minPriceJpy: number;
  maxPriceJpy: number;
  priceChangeJpy: number;
  priceChangePct: number | null;
  recentPoints: Array<{ priceJpy: number; observedDate: string }>;
};

export type PeerPriceCandidateRow = {
  id?: string;
  productId?: string | null;
  titleRaw?: string | null;
  normalizedTitle?: string | null;
  conditionGrade?: ConditionGrade | string | null;
  categoryToyType?: ToyType | string | null;
  priceCurrent: number;
  shippingFee?: number | null;
  priceTotalEst?: number | null;
  status?: string | null;
  listingType?: string | null;
  source?: { displayName?: string | null } | null;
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

function selectNarrowPeerPool(
  target: Pick<
    PublicFillerItemRow,
    | "id"
    | "productId"
    | "titleRaw"
    | "normalizedTitle"
    | "conditionGrade"
    | "categoryIp"
    | "categoryToyType"
  >,
  peers: readonly PeerPriceCandidateRow[],
): {
  selectedPeers: PeerPriceCandidateRow[];
  bucketScope: PeerBucketScope;
  bucketKey: string;
} | null {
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
      return {
        selectedPeers: sameProduct,
        bucketScope: "same_product",
        bucketKey: `product:${target.productId}`,
      };
    }
  }

  const targetTitle = target.normalizedTitle || target.titleRaw;
  const targetLine = detectPeerProductLine(targetTitle);

  // 2. Same productLine + model/series title similarity
  const sameModel = pool.filter((peer) => {
    const peerTitle = peer.normalizedTitle || peer.titleRaw;
    if (!peerTitle) return false;
    const peerLine = detectPeerProductLine(peerTitle);
    if (
      targetLine !== "standard" &&
      targetLine !== "unknown" &&
      peerLine !== targetLine
    ) {
      return false;
    }
    return titleSimilarity(targetTitle, peerTitle) >= 0.35;
  });
  if (sameModel.length >= 3) {
    return {
      selectedPeers: sameModel,
      bucketScope: "same_model_series",
      bucketKey: `${target.categoryIp}:${target.categoryToyType}:${targetLine}:model`,
    };
  }

  // 3. Same edition/series line inside category bucket (prevents CSM vs DX or SHF 真骨彫 vs regular mixing)
  if (targetLine !== "standard" && targetLine !== "unknown") {
    const sameLine = pool.filter((peer) => {
      const peerTitle = peer.normalizedTitle || peer.titleRaw;
      return (
        Boolean(peerTitle) && detectPeerProductLine(peerTitle) === targetLine
      );
    });
    if (sameLine.length >= 3) {
      return {
        selectedPeers: sameLine,
        bucketScope: "same_series_line",
        bucketKey: `${target.categoryIp}:${target.categoryToyType}:${targetLine}`,
      };
    }
  }

  // 4. Filtered category fallback
  return {
    selectedPeers: pool,
    bucketScope: "category_fallback",
    bucketKey: `${target.categoryIp}:${target.categoryToyType}`,
  };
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
  const chosen = selectNarrowPeerPool(target, peers);
  if (!chosen) return null;
  const summary = summarizePrices(
    chosen.selectedPeers.map((peer) => peer.priceCurrent),
  );
  if (!summary) return null;
  return {
    ...summary,
    bucketScope: chosen.bucketScope,
    bucketKey: chosen.bucketKey,
  };
}

/**
 * R12: Builds rich strictly-public peer market context (price percentiles,
 * active/sold counts, target item discount vs median, and up to 5 closest
 * public comparable listings) to elevate input richness & pricing accuracy
 * without inflating batch item counts or output tokens.
 */
export function selectNarrowPeerMarketContext(
  target: Pick<
    PublicFillerItemRow,
    | "id"
    | "productId"
    | "titleRaw"
    | "normalizedTitle"
    | "conditionGrade"
    | "categoryIp"
    | "categoryToyType"
    | "priceCurrent"
  >,
  peers: readonly PeerPriceCandidateRow[],
): PeerMarketContext | null {
  const chosen = selectNarrowPeerPool(target, peers);
  if (!chosen) return null;
  const summary = summarizePrices(
    chosen.selectedPeers.map((peer) => peer.priceCurrent),
  );
  if (!summary) return null;
  const enrichedSummary: PeerPriceSummary = {
    ...summary,
    bucketScope: chosen.bucketScope,
    bucketKey: chosen.bucketKey,
  };
  let activePeerCount = 0;
  let soldPeerCount = 0;
  for (const peer of chosen.selectedPeers) {
    if (peer.status === "sold") soldPeerCount += 1;
    else if (peer.status === "active" || !peer.status) activePeerCount += 1;
  }
  const targetPrice =
    Number.isFinite(target.priceCurrent) && target.priceCurrent > 0
      ? target.priceCurrent
      : summary.medianJpy;
  const discountVsMedianPct =
    summary.medianJpy > 0
      ? Number(
          (((summary.medianJpy - targetPrice) / summary.medianJpy) * 100).toFixed(
            1,
          ),
        )
      : null;
  const priceBandPosition: PeerMarketContext["priceBandPosition"] =
    targetPrice <= summary.p25Jpy
      ? "below_p25"
      : targetPrice <= summary.medianJpy
        ? "p25_to_median"
        : targetPrice <= summary.p75Jpy
          ? "median_to_p75"
          : "above_p75";

  const targetTitle = target.normalizedTitle || target.titleRaw;
  const rankedComps = chosen.selectedPeers
    .filter((peer) => Boolean(peer.titleRaw?.trim()))
    .map((peer) => {
      const titleSim = titleSimilarity(
        targetTitle,
        peer.normalizedTitle || peer.titleRaw || "",
      );
      const priceDist =
        summary.medianJpy > 0
          ? Math.abs(peer.priceCurrent - targetPrice) / summary.medianJpy
          : 0;
      return { peer, score: titleSim * 2 - priceDist * 0.4 };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, 6)
    .map(({ peer }) => {
      const cleanTitle =
        redactPublicListingText(peer.titleRaw)?.slice(0, 100) ??
        String(peer.titleRaw ?? "").slice(0, 100);
      return {
        titleRaw: cleanTitle,
        priceCurrentJpy: peer.priceCurrent,
        ...(peer.shippingFee != null ? { shippingFeeJpy: peer.shippingFee } : {}),
        ...(peer.conditionGrade && peer.conditionGrade !== "unknown"
          ? { conditionGrade: String(peer.conditionGrade) }
          : {}),
        ...(peer.status ? { status: peer.status } : {}),
        ...(peer.listingType && peer.listingType !== "unknown"
          ? { listingType: peer.listingType }
          : {}),
        ...(peer.source?.displayName
          ? { platform: peer.source.displayName }
          : {}),
      };
    });

  return {
    summary: enrichedSummary,
    activePeerCount,
    soldPeerCount,
    discountVsMedianPct,
    priceBandPosition,
    comparablePeers: rankedComps,
  };
}

/**
 * R12: Summarizes public observed ItemPriceHistory entries into a compact
 * trajectory for prompt enrichment (strictly public marketplace prices).
 */
export function summarizeItemPriceHistory(
  rows: readonly ItemPriceHistoryPointRow[],
  currentPrice: number,
): ItemPriceHistorySummary | null {
  const valid = rows
    .filter(
      (row) =>
        Number.isFinite(row.priceCurrent) &&
        row.priceCurrent > 0 &&
        row.observedAt != null,
    )
    .map((row) => ({
      priceCurrent: row.priceCurrent,
      observedMs:
        row.observedAt instanceof Date
          ? row.observedAt.getTime()
          : Date.parse(String(row.observedAt)),
    }))
    .filter((row) => Number.isFinite(row.observedMs))
    .sort((a, b) => a.observedMs - b.observedMs);

  if (valid.length === 0) return null;
  const firstPriceJpy = valid[0]!.priceCurrent;
  const latestPrice =
    Number.isFinite(currentPrice) && currentPrice > 0
      ? currentPrice
      : valid[valid.length - 1]!.priceCurrent;
  let minPriceJpy = latestPrice;
  let maxPriceJpy = latestPrice;
  for (const row of valid) {
    if (row.priceCurrent < minPriceJpy) minPriceJpy = row.priceCurrent;
    if (row.priceCurrent > maxPriceJpy) maxPriceJpy = row.priceCurrent;
  }
  const priceChangeJpy = latestPrice - firstPriceJpy;
  const priceChangePct =
    firstPriceJpy > 0
      ? Number(((priceChangeJpy / firstPriceJpy) * 100).toFixed(1))
      : null;
  const recentPoints = valid.slice(-6).map((row) => ({
    priceJpy: row.priceCurrent,
    observedDate: new Date(row.observedMs).toISOString().slice(0, 10),
  }));
  return {
    observationCount: valid.length,
    firstPriceJpy,
    minPriceJpy,
    maxPriceJpy,
    priceChangeJpy,
    priceChangePct,
    recentPoints,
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
  conditionRaw?: string | null;
  priceCurrent: number;
  shippingFee: number | null;
  priceTotalEst?: number | null;
  listingType?: string | null;
  imageCount?: number | null;
  manufacturer?: Manufacturer | null;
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

type EnrichmentPromptPayloadEntry = {
  item: PublicFillerItemRow;
  rawDescLen: number;
  prunedDescLen: number;
  prunedDescription: ReturnType<typeof pruneDetailTextForBatch> | null;
  structured: ReturnType<typeof extractStructuredProductFacts> | null;
  payload: Record<string, unknown>;
  serializedChars: number;
  priorFailureCount: number;
  poisonRetry: boolean;
};

type PrefetchedEnrichmentSnapshot = {
  fetchedAtMs: number;
  rows: PublicFillerItemRow[];
  peerContexts: Map<string, PeerMarketContext | null>;
  priceHistories: Map<string, ItemPriceHistorySummary | null>;
  priorFailureCounts: Map<string, number>;
  promptPayloads: EnrichmentPromptPayloadEntry[];
  reservedIds: string[];
  descMaxChars: number;
  batchBoostActive: boolean;
  poisonRetryLoadShedEnabled: boolean;
  poisonRetryDescMaxChars: number;
};

type PrefetchedDuplicateSnapshot = {
  fetchedAtMs: number;
  candidates: DuplicateCandidateItem[];
  reservedIds: string[];
};

@Injectable()
export class AiFillerService implements OnModuleInit {
  private readonly logger = new Logger(AiFillerService.name);
  private readonly processStartedAtMs = Date.now();
  private firstDispatchAtMs = 0;
  private startupPrefetchTriggered = false;
  private startupPrefetchReadyAtMs = 0;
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

  // R10/R12: Multi-slot pre-assembled background candidate prefetch queues
  // (overlaps DB fetch + peer/history enrichment + payload assembly with MegaSeek HTTP wait)
  private readonly prefetchedEnrichmentQueues: Record<
    "backfill" | "deep_analysis",
    PrefetchedEnrichmentSnapshot[]
  > = {
    backfill: [],
    deep_analysis: [],
  };
  private readonly prefetchedDuplicateQueue: PrefetchedDuplicateSnapshot[] = [];
  private readonly prefetchedItemIdsByKind: Record<
    "backfill" | "deep_analysis" | "duplicate_detection",
    Set<string>
  > = {
    backfill: new Set(),
    deep_analysis: new Set(),
    duplicate_detection: new Set(),
  };
  private readonly prefetchInFlight = new Set<
    "backfill" | "deep_analysis" | "duplicate_detection"
  >();

  // R10: Short-TTL peer-price bucket cache (avoids 10-40 repeated DB queries every cycle)
  private readonly peerBucketCache = new Map<
    string,
    { expiresAtMs: number; rows: PeerPriceCandidateRow[] }
  >();

  // R10: Market content all-done short-circuit for current UTC day+week (0ms when 16/16 done)
  private marketAllDoneKey: string | null = null;

  // R11/R12/R13: Per-bucket adaptive batch cap so heavy/long/high-risk, truncated,
  // or persistently slow (>110s) buckets step down and recover independently.
  private readonly adaptiveBucketState = new Map<
    string,
    {
      limit: number;
      cleanStreak: number;
      shrunkAtMs: number;
      recentTimeoutCount: number;
      lastTimeoutAtMs: number;
      slowStreak?: number;
    }
  >();
  private duplicateSlowStreak = 0;

  // R10/R11/R12/R13/R14: Rolling 60-minute cycle & batch phase timing + split-source + long-tail quantiles + queueWait by kind
  private readonly timingEvents: Array<{
    atMs: number;
    kind: FillerWorkloadKind;
    candidateFetchMs: number;
    llmBatchMs: number;
    upstreamLlmMs: number;
    dispatchWaitMs: number;
    admissionWaitMs: number;
    persistMs: number;
    batchGapMs: number | null;
    batchInterCompletionMs: number | null;
    splits: number;
    preSplits: number;
    slowBatchTrims: number;
    requests: number;
    sameSliceRetries: number;
    truncationRegroups: number;
    queueDeadlineTimeouts: number;
    totalTokens: number;
    inputTokens: number;
    outputTokens: number;
    tokenSampleRequests: number;
    prefetchHit: boolean;
    isPrefetchableFetch: boolean;
    sizeBucket?: EnrichmentSizeBucket;
    riskTier?: "high" | "normal";
    batchItems?: number;
    batchMembers?: number;
    splitCauses?: FillerSplitCause[];
    isBatchCompletion?: boolean;
  }> = [];
  private readonly dispatchGateEvents: Array<{
    atMs: number;
    reason: FillerDispatchGateReason;
  }> = [];
  // R15: Event-driven slot-release listeners + defer-align telemetry + 60m sustained guard state
  private readonly slotReleaseListeners = new Set<() => void>();
  private activeDeferAlignWaiters = 0;
  private readonly deferAlignEvents: Array<{
    atMs: number;
    aligned: boolean;
    waitMs: number;
  }> = [];
  private sustainedBelowSinceMs: number | null = null;
  // R32: cumulative processed/failed snapshots for rolling 15m success rate
  private readonly boostSrSnapshots: BoostSrSnapshot[] = [];
  private lastDbSustained60m: {
    updatedAtMs: number;
    windowActualSeconds: number;
    settledTokens: number;
    requests: number;
    avgTokensPerRequest: number | null;
    settledRatePerDay: number | null;
  } | null = null;
  private lastBatchCompletedAtMs = 0;
  private lastBatchSlotReleasedAtMs = 0;
  private totalDuplicateSkips = 0;
  private readonly batchStaggerEvents: Array<{
    atMs: number;
    kind: "pack_stagger" | "asymmetric_presplit";
  }> = [];

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: AiGatewayService,
    private readonly productAi: ProductAiService,
  ) {}

  onModuleInit(): void {
    if (process.env.NODE_ENV?.trim().toLowerCase() === "test") return;
    const cfg = this.config();
    const opsSwitches = readAiOpsSwitches();
    if (
      !cfg.enabled ||
      !cfg.prefetchEnabled ||
      !cfg.startupWarmupPrefetchEnabled ||
      opsSwitches.egressDisabled ||
      opsSwitches.backgroundDisabled
    ) {
      return;
    }
    this.startupPrefetchTriggered = true;
    const now = new Date();
    // R15: Pre-warm all 3 main prefetch queues asynchronously on API boot so
    // the very first worker cycle after deploy hits warm cache (~0ms DB fetch).
    if (cfg.switches.backfill) {
      this.triggerEnrichmentPrefetch("backfill", cfg, cfg.maxBatchesPerCycle, now);
    }
    if (cfg.switches.deep_analysis) {
      this.triggerEnrichmentPrefetch(
        "deep_analysis",
        cfg,
        cfg.maxBatchesPerCycle,
        now,
      );
    }
    if (cfg.switches.duplicate_detection) {
      this.triggerDuplicatePrefetch(cfg, cfg.maxBatchesPerCycle, now);
    }
  }

  private syncAdmissionFromOpsSwitches(
    opsSwitches = readAiOpsSwitches(),
  ): void {
    const admission = this.gateway.globalAdmission;
    if (!admission) return;
    if (typeof admission.applyOpsSwitches === "function") {
      admission.applyOpsSwitches(opsSwitches);
      return;
    }
    admission.setBackgroundMaxConcurrency?.(
      opsSwitches.backgroundMaxConcurrency,
    );
    admission.setBackgroundRpmLimit?.(opsSwitches.backgroundRpmLimit);
    admission.setIdleSlotBorrowEnabled?.(opsSwitches.idleSlotBorrowEnabled);
    admission.setIdleSlotBorrowStartupWarmupMs?.(
      opsSwitches.idleSlotBorrowStartupWarmupMs,
    );
    admission.setStepped429RecoveryPolicy?.({
      enabled: opsSwitches.stepped429RecoveryEnabled,
      shortCooldownMs: opsSwitches.idleSlotBorrow429ShortCooldownMs,
      probeCleanStreak: opsSwitches.idleSlotBorrow429ProbeCleanStreak,
      fullCleanStreak: opsSwitches.idleSlotBorrow429FullCleanStreak,
      probeBgRpm: opsSwitches.idleSlotBorrow429ProbeBgRpm,
      probeMinSpacingMs: opsSwitches.idleSlotBorrow429ProbeMinSpacingMs,
    });
    admission.setDispatchPacingPolicy?.({
      enabled: opsSwitches.dispatchPacingEnabled,
      minSpacingMs: opsSwitches.dispatchMinSpacingMs,
    });
    admission.setConcurrencyRampPolicy?.({
      enabled: opsSwitches.concurrencyRampEnabled,
      staggerMs: opsSwitches.concurrencyRampStaggerMs,
    });
    admission.setConcurrencyCapPolicy?.({
      enabled: opsSwitches.concurrencyCapLearningEnabled,
      holdMs: opsSwitches.concurrencyCapHoldMs,
      maxHoldMs: opsSwitches.concurrencyCapMaxHoldMs,
      cleanProbeMs: opsSwitches.concurrencyCapCleanProbeMs,
    });
    admission.setTpmPacingPolicy?.({
      enabled: opsSwitches.tpmPacingEnabled,
      budgetPerMin: opsSwitches.tpmPacingBudgetPerMin,
    });
  }

  private recordBatchStaggerEvent(
    kind: "pack_stagger" | "asymmetric_presplit",
    nowMs: number,
  ): void {
    this.batchStaggerEvents.push({ atMs: nowMs, kind });
    const cutoff = nowMs - FILLER_TIMING_WINDOW_MS;
    while (
      this.batchStaggerEvents.length > 0 &&
      this.batchStaggerEvents[0]!.atMs < cutoff
    ) {
      this.batchStaggerEvents.shift();
    }
    if (this.batchStaggerEvents.length > MAX_FILLER_TIMING_EVENTS) {
      this.batchStaggerEvents.splice(
        0,
        this.batchStaggerEvents.length - MAX_FILLER_TIMING_EVENTS,
      );
    }
  }

  private liveAdmissionState(
    quotaState: GatewayQuotaState,
    nowMs: number,
    fallbackBgConcurrency: number,
  ): {
    liveEffectiveBg: number;
    gatewayActive: number;
    externalActive: number;
    cooldownActive: boolean;
    avgServiceMs: number;
    pacingIntervalMs: number;
  } {
    let liveEffectiveBg = Math.max(1, Math.floor(fallbackBgConcurrency));
    let gatewayActive = this.activeDispatchCount;
    let cooldownActive = false;
    let avgServiceMs = 0;
    let pacingIntervalMs = 0;

    const admission = this.gateway.globalAdmission;
    if (admission && typeof admission.effectiveLimits === "function") {
      this.syncAdmissionFromOpsSwitches();
      const limits = admission.effectiveLimits(quotaState, nowMs);
      if (
        typeof limits?.effectiveBgConcurrency === "number" &&
        Number.isFinite(limits.effectiveBgConcurrency) &&
        limits.effectiveBgConcurrency >= 1
      ) {
        liveEffectiveBg = Math.floor(limits.effectiveBgConcurrency);
      }
      if (typeof admission.localDiagnostics === "function") {
        const diag = admission.localDiagnostics(nowMs, quotaState);
        if (typeof diag?.activeCount === "number" && Number.isFinite(diag.activeCount)) {
          gatewayActive = Math.max(0, Math.floor(diag.activeCount));
        }
        cooldownActive = Boolean(diag?.cooldownActive);
        const svcSec = diag?.slotUtilization15m?.avgServiceSeconds;
        if (typeof svcSec === "number" && Number.isFinite(svcSec) && svcSec > 0) {
          avgServiceMs = Math.round(svcSec * 1_000);
        }
        // R42: mirror admission smooth spacing for a typical batch
        // (13,500 inflated-estimate tokens, conc3 budget factor) so the
        // dispatch gate can tell pacing-bound from concurrency-bound.
        const tp = diag?.tpmPacing;
        if (tp?.enabled && tp.budgetPerMin > 0) {
          const factor =
            liveEffectiveBg >= 3 && tp.tpmConc3BudgetFactor > 0
              ? tp.tpmConc3BudgetFactor
              : 1;
          pacingIntervalMs = Math.min(
            30_000,
            Math.round((13_500 / (tp.budgetPerMin * factor)) * 60_000),
          );
        }
      }
    }

    if (avgServiceMs <= 0) {
      const cutoff = nowMs - FILLER_TIMING_WINDOW_MS;
      let sum = 0;
      let cnt = 0;
      for (const ev of this.timingEvents) {
        if (ev.atMs < cutoff || !ev.isBatchCompletion) continue;
        const dur = ev.upstreamLlmMs > 0 ? ev.upstreamLlmMs : ev.llmBatchMs;
        if (dur > 0) {
          sum += dur;
          cnt += 1;
        }
      }
      avgServiceMs = cnt > 0 ? Math.round(sum / cnt) : 50_000;
    }

    const externalActive = Math.max(0, gatewayActive - this.activeDispatchCount);
    return {
      liveEffectiveBg,
      gatewayActive,
      externalActive,
      cooldownActive,
      avgServiceMs,
      pacingIntervalMs,
    };
  }

  private evaluateLiveDispatchGate(
    cfg: FillerConfig,
    quotaState: GatewayQuotaState,
    fallbackBgConcurrency: number,
    nowMs: number,
  ): FillerDispatchGateDecision {
    const live = this.liveAdmissionState(quotaState, nowMs, fallbackBgConcurrency);
    return evaluateFillerDispatchGate({
      enabled: cfg.dispatchGateEnabled,
      cooldownActive: live.cooldownActive,
      liveEffectiveBg: Math.min(fallbackBgConcurrency, live.liveEffectiveBg),
      activeDispatchCount: this.activeDispatchCount,
      externalActive: live.externalActive,
      queuedWaiters: this.dispatchWaiters.length,
      queueBuffer: cfg.dispatchQueueBuffer,
      avgServiceMs: live.avgServiceMs,
      maxEstQueueWaitMs: cfg.dispatchMaxEstQueueWaitMs,
      pacingIntervalMs: cfg.dispatchPacingAwareGateEnabled
        ? live.pacingIntervalMs
        : 0,
    });
  }

  private recordDispatchGateDeferred(
    reason: FillerDispatchGateReason,
    nowMs: number,
  ): void {
    this.dispatchGateEvents.push({ atMs: nowMs, reason });
    const cutoff = nowMs - FILLER_LONG_TIMING_WINDOW_MS;
    while (
      this.dispatchGateEvents.length > 0 &&
      this.dispatchGateEvents[0]!.atMs < cutoff
    ) {
      this.dispatchGateEvents.shift();
    }
    if (this.dispatchGateEvents.length > MAX_FILLER_TIMING_EVENTS) {
      this.dispatchGateEvents.splice(
        0,
        this.dispatchGateEvents.length - MAX_FILLER_TIMING_EVENTS,
      );
    }
  }

  private recordDeferAlignEvent(
    atMs: number,
    aligned: boolean,
    waitMs: number,
  ): void {
    this.deferAlignEvents.push({
      atMs,
      aligned,
      waitMs: Math.max(0, Math.round(waitMs)),
    });
    const cutoff = atMs - FILLER_LONG_TIMING_WINDOW_MS;
    while (
      this.deferAlignEvents.length > 0 &&
      this.deferAlignEvents[0]!.atMs < cutoff
    ) {
      this.deferAlignEvents.shift();
    }
    if (this.deferAlignEvents.length > MAX_FILLER_TIMING_EVENTS) {
      this.deferAlignEvents.splice(
        0,
        this.deferAlignEvents.length - MAX_FILLER_TIMING_EVENTS,
      );
    }
  }

  /**
   * R15: Event-driven wait for ANY filler dispatch slot or global admission
   * lease release so deferred cycles wake in <1ms instead of waiting up to
   * 6s for the next BullMQ repeatable tick.
   */
  private waitForSlotRelease(maxWaitMs: number): Promise<boolean> {
    const boundedMs = Math.max(10, Math.floor(maxWaitMs));
    return new Promise<boolean>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let unsubAdmission: (() => void) | undefined;
      const listener = () => finish(true);
      const finish = (released: boolean) => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        this.slotReleaseListeners.delete(listener);
        unsubAdmission?.();
        unsubAdmission = undefined;
        resolve(released);
      };
      this.slotReleaseListeners.add(listener);
      if (typeof this.gateway.globalAdmission?.onLeaseReleased === "function") {
        unsubAdmission = this.gateway.globalAdmission.onLeaseReleased(listener);
      }
      timer = setTimeout(() => finish(false), boundedMs);
      timer.unref?.();
    });
  }

  private notifySlotReleased(): void {
    if (this.slotReleaseListeners.size === 0) return;
    // R16: Wake only the oldest FIFO waiter when 1 slot frees (prevents
    // thundering-herd burst when multiple deferAlign waiters wake together).
    const first = this.slotReleaseListeners.values().next().value;
    if (!first) return;
    this.slotReleaseListeners.delete(first);
    try {
      first();
    } catch {
      // Ignore listener errors so slot release never stalls.
    }
  }

  private acquireFillerDispatchSlot(
    maxConcurrent: number | (() => number),
    shouldContinue?: () => boolean,
    options?: {
      maxQueueDepth?: number;
      maxWaitMs?: number;
    },
  ): Promise<(() => void) | null> {
    const resolveCap = () => {
      const raw =
        typeof maxConcurrent === "function" ? maxConcurrent() : maxConcurrent;
      return Math.max(1, Math.floor(Number.isFinite(raw) ? raw : 1));
    };
    if (shouldContinue && !shouldContinue()) return Promise.resolve(null);
    if (this.activeDispatchCount < resolveCap()) {
      this.activeDispatchCount += 1;
      if (this.firstDispatchAtMs === 0) this.firstDispatchAtMs = Date.now();
      return Promise.resolve(this.createDispatchRelease());
    }
    if (
      typeof options?.maxQueueDepth === "number" &&
      this.dispatchWaiters.length >= Math.max(0, Math.floor(options.maxQueueDepth))
    ) {
      return Promise.resolve(null);
    }
    return new Promise<(() => void) | null>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanupAndResolve = (release: (() => void) | null) => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        resolve(release);
      };
      const tryWake = () => {
        if (settled) return;
        if (shouldContinue && !shouldContinue()) {
          cleanupAndResolve(null);
          return;
        }
        if (this.activeDispatchCount < resolveCap()) {
          this.activeDispatchCount += 1;
          if (this.firstDispatchAtMs === 0) this.firstDispatchAtMs = Date.now();
          cleanupAndResolve(this.createDispatchRelease());
          return;
        }
        this.dispatchWaiters.push(tryWake);
      };
      if (
        typeof options?.maxWaitMs === "number" &&
        Number.isFinite(options.maxWaitMs) &&
        options.maxWaitMs > 0
      ) {
        timer = setTimeout(() => {
          const idx = this.dispatchWaiters.indexOf(tryWake);
          if (idx >= 0) this.dispatchWaiters.splice(idx, 1);
          cleanupAndResolve(null);
        }, Math.max(10, Math.floor(options.maxWaitMs)));
        timer.unref?.();
      }
      this.dispatchWaiters.push(tryWake);
    });
  }

  private createDispatchRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.lastBatchSlotReleasedAtMs = Date.now();
      this.activeDispatchCount = Math.max(0, this.activeDispatchCount - 1);
      // Wake queued batch waiters cleanly (tryWake checks live cap & re-queues if full)
      const count = this.dispatchWaiters.length;
      for (let i = 0; i < count; i += 1) {
        const next = this.dispatchWaiters.shift();
        if (!next) break;
        const before = this.activeDispatchCount;
        next();
        if (this.activeDispatchCount > before) break;
      }
      // R15: Notify any event-aligned deferred callers immediately on slot release
      this.notifySlotReleased();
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
    cfg: Pick<
      FillerConfig,
      | "adaptiveHealthyFloor"
      | "adaptiveDegradedFloor"
      | "truncationHalfBatchDirect"
    >,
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
            ? Math.min(baseCap, 4)
            : sizeBucket === "medium"
              ? Math.min(baseCap, Math.min(cfg.adaptiveHealthyFloor, mode === "deep_analysis" ? 6 : 8))
              : Math.min(baseCap, Math.min(cfg.adaptiveHealthyFloor, mode === "deep_analysis" ? 6 : 8));
    const floor = health.degraded
      ? Math.min(healthyBucketFloor, cfg.adaptiveDegradedFloor)
      : healthyBucketFloor;
    const referenceSize = Math.min(currentLimit, timedOutSliceSize);
    // R12: On truncation, step directly to half-batch (floored at bucket floor)
    // instead of creeping -2 per cycle (e.g. 20->18->16->14) across repeated splits.
    const nextLimit =
      cause === "truncation" && cfg.truncationHalfBatchDirect
        ? Math.max(
            floor,
            Math.min(
              baseCap,
              Math.max(1, Math.floor(referenceSize / 2)),
            ),
          )
        : Math.max(
            floor,
            Math.min(baseCap, referenceSize - (currentLimit <= 6 ? 1 : 2)),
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
          slowStreak: 0,
        });
      }
    }
  }

  /**
   * R13: Records a completed slow long-tail batch (e.g. >=110s upstream) for an
   * enrichment bucket. After 2 consecutive slow batches (or a single severe
   * >=135s batch), gently trims the bucket cap before it hits TIMEOUT.
   */
  private recordSlowBucketBatch(
    mode: "backfill" | "deep_analysis",
    sizeBucket: EnrichmentSizeBucket,
    riskTier: "high" | "normal",
    batchItemCount: number,
    baseCap: number,
    upstreamMs: number,
    cfg: Pick<
      FillerConfig,
      "longTailGovernorEnabled" | "longTailSlowThresholdMs" | "adaptiveHealthyFloor"
    >,
    nowMs: number,
  ): boolean {
    if (!cfg.longTailGovernorEnabled || upstreamMs < cfg.longTailSlowThresholdMs) {
      const key = this.adaptiveBucketKey(mode, sizeBucket, riskTier);
      const existing = this.adaptiveBucketState.get(key);
      if (existing && existing.slowStreak) {
        existing.slowStreak = 0;
      }
      return false;
    }
    const key = this.adaptiveBucketKey(mode, sizeBucket, riskTier);
    const existing = this.adaptiveBucketState.get(key);
    const currentLimit = existing?.limit ?? baseCap;
    const nextSlowStreak = (existing?.slowStreak ?? 0) + 1;
    const severeSlow = upstreamMs >= Math.max(135_000, cfg.longTailSlowThresholdMs + 25_000);
    if (!severeSlow && nextSlowStreak < 2) {
      this.adaptiveBucketState.set(key, {
        limit: currentLimit,
        cleanStreak: existing?.cleanStreak ?? 0,
        shrunkAtMs: existing?.shrunkAtMs ?? nowMs,
        recentTimeoutCount: existing?.recentTimeoutCount ?? 0,
        lastTimeoutAtMs: existing?.lastTimeoutAtMs ?? 0,
        slowStreak: nextSlowStreak,
      });
      return false;
    }
    const floor =
      sizeBucket === "ultra_long"
        ? 2
        : riskTier === "high"
          ? Math.min(baseCap, sizeBucket === "long" ? 3 : 4)
          : sizeBucket === "long"
            ? Math.min(baseCap, 4)
            : Math.min(
                baseCap,
                Math.min(cfg.adaptiveHealthyFloor, mode === "deep_analysis" ? 6 : 8),
              );
    const reference = Math.min(currentLimit, Math.max(1, batchItemCount));
    const nextLimit = Math.max(floor, reference - (reference <= 6 ? 1 : 2));
    if (nextLimit >= currentLimit) {
      return false;
    }
    this.adaptiveBucketState.set(key, {
      limit: nextLimit,
      cleanStreak: 0,
      shrunkAtMs: nowMs,
      recentTimeoutCount: 0,
      lastTimeoutAtMs: 0,
      slowStreak: 0,
    });
    return true;
  }

  /**
   * R13/R14: Estimates live upstream ms per item from recent 15-minute clean
   * completions for the given workload kind (preferring the exact enrichment
   * bucket when >=2 samples exist, falling back to kind-level observations so
   * backfill adapts quickly across mixed buckets).
   */
  private observedUpstreamMsPerItemFor(
    kind: "backfill" | "deep_analysis" | "duplicate_detection",
    nowMs: number,
    sizeBucket?: EnrichmentSizeBucket,
  ): number | null {
    const cutoff = nowMs - FILLER_TIMING_WINDOW_MS;
    let bucketSamples = 0;
    let bucketUpstreamSum = 0;
    let bucketItemsSum = 0;
    let kindSamples = 0;
    let kindUpstreamSum = 0;
    let kindItemsSum = 0;
    for (const ev of this.timingEvents) {
      if (ev.atMs < cutoff || !ev.isBatchCompletion || ev.kind !== kind) continue;
      if (ev.splits > 0) continue;
      const dur = ev.upstreamLlmMs > 0 ? ev.upstreamLlmMs : ev.llmBatchMs;
      if (dur <= 0 || !ev.batchItems || ev.batchItems <= 0) continue;
      kindSamples += 1;
      kindUpstreamSum += dur;
      kindItemsSum += ev.batchItems;
      if (sizeBucket && ev.sizeBucket === sizeBucket) {
        bucketSamples += 1;
        bucketUpstreamSum += dur;
        bucketItemsSum += ev.batchItems;
      }
    }
    if (sizeBucket && bucketSamples >= 2 && bucketItemsSum > 0) {
      return bucketUpstreamSum / bucketItemsSum;
    }
    if (kindSamples >= 2 && kindItemsSum > 0) {
      return kindUpstreamSum / kindItemsSum;
    }
    return null;
  }

  /**
   * R14: Estimates live generated output tokens per item from recent clean
   * completions (bucket-first with kind-level fallback when >=2 samples exist).
   */
  private observedOutputTokensPerItemFor(
    kind: "backfill" | "deep_analysis" | "duplicate_detection",
    nowMs: number,
    sizeBucket?: EnrichmentSizeBucket,
  ): number | null {
    const cutoff = nowMs - FILLER_TIMING_WINDOW_MS;
    let bucketSamples = 0;
    let bucketOutSum = 0;
    let bucketItemsSum = 0;
    let kindSamples = 0;
    let kindOutSum = 0;
    let kindItemsSum = 0;
    for (const ev of this.timingEvents) {
      if (ev.atMs < cutoff || !ev.isBatchCompletion || ev.kind !== kind) continue;
      if (ev.splits > 0) continue;
      if (ev.outputTokens <= 0 || !ev.batchItems || ev.batchItems <= 0) continue;
      kindSamples += 1;
      kindOutSum += ev.outputTokens;
      kindItemsSum += ev.batchItems;
      if (sizeBucket && ev.sizeBucket === sizeBucket) {
        bucketSamples += 1;
        bucketOutSum += ev.outputTokens;
        bucketItemsSum += ev.batchItems;
      }
    }
    if (sizeBucket && bucketSamples >= 2 && bucketItemsSum > 0) {
      return bucketOutSum / bucketItemsSum;
    }
    if (kindSamples >= 2 && kindItemsSum > 0) {
      return kindOutSum / kindItemsSum;
    }
    return null;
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
          mode,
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
          mode,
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
          mode,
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
          mode,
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
    upstreamLlmMs?: number;
    dispatchWaitMs?: number;
    admissionWaitMs?: number;
    persistMs?: number;
    batchGapMs?: number | null;
    splits?: number;
    preSplits?: number;
    slowBatchTrims?: number;
    requests?: number;
    sameSliceRetries?: number;
    truncationRegroups?: number;
    queueDeadlineTimeouts?: number;
    totalTokens?: number;
    inputTokens?: number;
    outputTokens?: number;
    tokenSampleRequests?: number;
    prefetchHit?: boolean;
    isPrefetchableFetch?: boolean;
    sizeBucket?: EnrichmentSizeBucket;
    riskTier?: "high" | "normal";
    batchItems?: number;
    batchMembers?: number;
    splitCauses?: FillerSplitCause[];
    isBatchCompletion?: boolean;
  }): void {
    let batchInterCompletionMs: number | null = null;
    if (event.isBatchCompletion) {
      if (
        this.lastBatchCompletedAtMs > 0 &&
        event.atMs >= this.lastBatchCompletedAtMs
      ) {
        const delta = event.atMs - this.lastBatchCompletedAtMs;
        if (delta <= FILLER_TIMING_WINDOW_MS) batchInterCompletionMs = delta;
      }
      this.lastBatchCompletedAtMs = event.atMs;
    }
    const normalizedGap =
      typeof event.batchGapMs === "number" &&
      Number.isFinite(event.batchGapMs) &&
      event.batchGapMs >= 0 &&
      event.batchGapMs <= FILLER_TIMING_WINDOW_MS
        ? Math.round(event.batchGapMs)
        : null;
    this.timingEvents.push({
      atMs: event.atMs,
      kind: event.kind,
      candidateFetchMs: Math.max(0, Math.round(event.candidateFetchMs ?? 0)),
      llmBatchMs: Math.max(0, Math.round(event.llmBatchMs ?? 0)),
      upstreamLlmMs: Math.max(0, Math.round(event.upstreamLlmMs ?? 0)),
      dispatchWaitMs: Math.max(0, Math.round(event.dispatchWaitMs ?? 0)),
      admissionWaitMs: Math.max(0, Math.round(event.admissionWaitMs ?? 0)),
      persistMs: Math.max(0, Math.round(event.persistMs ?? 0)),
      batchGapMs: normalizedGap,
      batchInterCompletionMs,
      splits: Math.max(0, event.splits ?? 0),
      preSplits: Math.max(0, event.preSplits ?? 0),
      slowBatchTrims: Math.max(0, event.slowBatchTrims ?? 0),
      requests: Math.max(0, event.requests ?? 0),
      sameSliceRetries: Math.max(0, event.sameSliceRetries ?? 0),
      truncationRegroups: Math.max(0, event.truncationRegroups ?? 0),
      queueDeadlineTimeouts: Math.max(0, event.queueDeadlineTimeouts ?? 0),
      totalTokens: Math.max(0, Math.round(event.totalTokens ?? 0)),
      inputTokens: Math.max(0, Math.round(event.inputTokens ?? 0)),
      outputTokens: Math.max(0, Math.round(event.outputTokens ?? 0)),
      tokenSampleRequests: Math.max(0, Math.round(event.tokenSampleRequests ?? 0)),
      prefetchHit: Boolean(event.prefetchHit),
      isPrefetchableFetch: Boolean(
        event.isPrefetchableFetch ??
          (event.prefetchHit || (event.candidateFetchMs ?? 0) > 0),
      ),
      sizeBucket: event.sizeBucket,
      riskTier: event.riskTier,
      batchItems: event.batchItems,
      batchMembers: event.batchMembers,
      splitCauses: event.splitCauses?.length ? [...event.splitCauses] : undefined,
      isBatchCompletion: Boolean(event.isBatchCompletion),
    });
    const cutoff = event.atMs - FILLER_LONG_TIMING_WINDOW_MS;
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
    const longCutoff = nowMs - FILLER_LONG_TIMING_WINDOW_MS;
    while (
      this.timingEvents.length > 0 &&
      this.timingEvents[0]!.atMs < longCutoff
    ) {
      this.timingEvents.shift();
    }
    const cutoff = nowMs - FILLER_TIMING_WINDOW_MS;
    let fetchCount = 0;
    let fetchSum = 0;
    let llmCount = 0;
    let llmSum = 0;
    let upstreamCount = 0;
    let upstreamSum = 0;
    let dispatchWaitCount = 0;
    let dispatchWaitSum = 0;
    let admissionWaitCount = 0;
    let admissionWaitSum = 0;
    let slotWaitCount = 0;
    let slotWaitSum = 0;
    let maxSlotWait = 0;
    let persistCount = 0;
    let persistSum = 0;
    let gapCount = 0;
    let gapSum = 0;
    let maxGap = 0;
    let interCompletionCount = 0;
    let interCompletionSum = 0;
    let maxInterCompletion = 0;
    let splits15m = 0;
    let preSplits15m = 0;
    let slowBatchTrims15m = 0;
    let requests15m = 0;
    let sameSliceRetries15m = 0;
    let truncationRegroups15m = 0;
    let prefetchHits15m = 0;
    let prefetchMisses15m = 0;
    let settledTokens15m = 0;
    let inputTokens15m = 0;
    let outputTokens15m = 0;
    let tokenSampleRequests15m = 0;
    const allLlmBatchSamples: number[] = [];
    const allUpstreamSamples: number[] = [];

    type BucketAcc = {
      batches: number;
      requests: number;
      splits: number;
      preSplits: number;
      llmMsSum: number;
      llmCount: number;
      llmSamples: number[];
      upstreamSamples: number[];
      dispatchWaitSamples: number[];
      admissionWaitSamples: number[];
      totalQueueWaitSamples: number[];
      queueDeadlineTimeouts: number;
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
      preSplits: 0,
      llmMsSum: 0,
      llmCount: 0,
      llmSamples: [],
      upstreamSamples: [],
      dispatchWaitSamples: [],
      admissionWaitSamples: [],
      totalQueueWaitSamples: [],
      queueDeadlineTimeouts: 0,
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
      preSplits: number;
      sameSliceRetries: number;
      truncationRegroups: number;
      llmMsSum: number;
      llmCount: number;
      llmSamples: number[];
      upstreamSamples: number[];
      dispatchWaitSamples: number[];
      admissionWaitSamples: number[];
      totalQueueWaitSamples: number[];
      queueDeadlineTimeouts: number;
      itemsSum: number;
      itemsCount: number;
      membersSum: number;
      membersCount: number;
      totalTokens: number;
      inputTokens: number;
      outputTokens: number;
      tokenSampleRequests: number;
      causes: Partial<Record<FillerSplitCause, number>>;
    };
    const makeKindAcc = (): KindAcc => ({
      batches: 0,
      requests: 0,
      splits: 0,
      preSplits: 0,
      sameSliceRetries: 0,
      truncationRegroups: 0,
      llmMsSum: 0,
      llmCount: 0,
      llmSamples: [],
      upstreamSamples: [],
      dispatchWaitSamples: [],
      admissionWaitSamples: [],
      totalQueueWaitSamples: [],
      queueDeadlineTimeouts: 0,
      itemsSum: 0,
      itemsCount: 0,
      membersSum: 0,
      membersCount: 0,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      tokenSampleRequests: 0,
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
      if (ev.atMs < cutoff) continue;
      if (ev.isPrefetchableFetch) {
        fetchCount += 1;
        fetchSum += ev.candidateFetchMs;
        if (ev.prefetchHit) prefetchHits15m += 1;
        else prefetchMisses15m += 1;
      } else if (ev.candidateFetchMs > 0) {
        fetchCount += 1;
        fetchSum += ev.candidateFetchMs;
      }
      if (ev.llmBatchMs > 0) {
        llmCount += 1;
        llmSum += ev.llmBatchMs;
        allLlmBatchSamples.push(ev.llmBatchMs);
      }
      if (ev.upstreamLlmMs > 0) {
        upstreamCount += 1;
        upstreamSum += ev.upstreamLlmMs;
        allUpstreamSamples.push(ev.upstreamLlmMs);
      }
      if (ev.isBatchCompletion) {
        dispatchWaitCount += 1;
        dispatchWaitSum += ev.dispatchWaitMs;
        admissionWaitCount += 1;
        admissionWaitSum += ev.admissionWaitMs;
        const totalSlotWait = ev.dispatchWaitMs + ev.admissionWaitMs;
        slotWaitCount += 1;
        slotWaitSum += totalSlotWait;
        if (totalSlotWait > maxSlotWait) maxSlotWait = totalSlotWait;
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
      if (ev.batchInterCompletionMs !== null) {
        interCompletionCount += 1;
        interCompletionSum += ev.batchInterCompletionMs;
        if (ev.batchInterCompletionMs > maxInterCompletion) {
          maxInterCompletion = ev.batchInterCompletionMs;
        }
      }
      splits15m += ev.splits;
      preSplits15m += ev.preSplits;
      slowBatchTrims15m += ev.slowBatchTrims;
      requests15m += ev.requests;
      sameSliceRetries15m += ev.sameSliceRetries;
      truncationRegroups15m += ev.truncationRegroups;
      settledTokens15m += ev.totalTokens;
      inputTokens15m += ev.inputTokens;
      outputTokens15m += ev.outputTokens;
      tokenSampleRequests15m += ev.tokenSampleRequests;

      if (ev.splitCauses) {
        for (const cause of ev.splitCauses) {
          splitCauses15m[cause] = (splitCauses15m[cause] ?? 0) + 1;
        }
      }

      if (
        ev.isBatchCompletion ||
        ev.requests > 0 ||
        ev.splits > 0 ||
        ev.queueDeadlineTimeouts > 0
      ) {
        const ka = kindAccs[ev.kind];
        if (ev.isBatchCompletion) {
          ka.batches += 1;
          ka.dispatchWaitSamples.push(ev.dispatchWaitMs);
          ka.admissionWaitSamples.push(ev.admissionWaitMs);
          ka.totalQueueWaitSamples.push(ev.dispatchWaitMs + ev.admissionWaitMs);
        }
        ka.queueDeadlineTimeouts += ev.queueDeadlineTimeouts;
        ka.requests += ev.requests;
        ka.splits += ev.splits;
        ka.preSplits += ev.preSplits;
        ka.sameSliceRetries += ev.sameSliceRetries;
        ka.truncationRegroups += ev.truncationRegroups;
        ka.totalTokens += ev.totalTokens;
        ka.inputTokens += ev.inputTokens;
        ka.outputTokens += ev.outputTokens;
        ka.tokenSampleRequests += ev.tokenSampleRequests;
        if (ev.llmBatchMs > 0) {
          ka.llmMsSum += ev.llmBatchMs;
          ka.llmCount += 1;
          ka.llmSamples.push(ev.llmBatchMs);
        }
        if (ev.upstreamLlmMs > 0) {
          ka.upstreamSamples.push(ev.upstreamLlmMs);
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
        ba.preSplits += ev.preSplits;
        if (ev.llmBatchMs > 0) {
          ba.llmMsSum += ev.llmBatchMs;
          ba.llmCount += 1;
          ba.llmSamples.push(ev.llmBatchMs);
        }
        if (ev.upstreamLlmMs > 0) {
          ba.upstreamSamples.push(ev.upstreamLlmMs);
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

    const formatBucket = (acc: BucketAcc) => {
      const llmQ = computeLatencyPercentiles(acc.llmSamples);
      const upQ = computeLatencyPercentiles(acc.upstreamSamples);
      return {
        batches: acc.batches,
        requests: acc.requests,
        splits: acc.splits,
        preSplits: acc.preSplits,
        splitRate:
          acc.requests > 0
            ? Number((acc.splits / acc.requests).toFixed(4))
            : null,
        avgLlmBatchMs:
          acc.llmCount > 0 ? Math.round(acc.llmMsSum / acc.llmCount) : null,
        p50LlmBatchMs: llmQ.p50,
        p90LlmBatchMs: llmQ.p90,
        p95LlmBatchMs: llmQ.p95,
        maxLlmBatchMs: llmQ.max,
        p50UpstreamLlmMs: upQ.p50,
        p95UpstreamLlmMs: upQ.p95,
        longTailOver90sCount: llmQ.over90sCount,
        longTailOver120sCount: llmQ.over120sCount,
        avgItemsPerBatch:
          acc.itemsCount > 0
            ? Number((acc.itemsSum / acc.itemsCount).toFixed(2))
            : null,
        highRiskBatches: acc.highRiskBatches,
        highRiskSplits: acc.highRiskSplits,
        causes: acc.causes,
      };
    };
    const sizeBucketStats = {
      short: formatBucket(bucketAccs.short),
      medium: formatBucket(bucketAccs.medium),
      long: formatBucket(bucketAccs.long),
      ultra_long: formatBucket(bucketAccs.ultra_long),
    };

    const summarizeNonNegativeMs = (raw: readonly number[]) => {
      if (raw.length === 0) {
        return { count: 0, avg: null as number | null, p95: null as number | null, max: null as number | null };
      }
      const sorted = [...raw].sort((a, b) => a - b);
      const sum = sorted.reduce((acc, v) => acc + v, 0);
      const p95Idx = Math.min(
        sorted.length - 1,
        Math.max(0, Math.ceil(sorted.length * 0.95) - 1),
      );
      return {
        count: sorted.length,
        avg: Math.round(sum / sorted.length),
        p95: Math.round(sorted[p95Idx]!),
        max: Math.round(sorted[sorted.length - 1]!),
      };
    };

    const formatKind = (acc: KindAcc) => {
      const llmQ = computeLatencyPercentiles(acc.llmSamples);
      const upQ = computeLatencyPercentiles(acc.upstreamSamples);
      const dispatchWaitQ = summarizeNonNegativeMs(acc.dispatchWaitSamples);
      const admissionWaitQ = summarizeNonNegativeMs(acc.admissionWaitSamples);
      const totalQueueWaitQ = summarizeNonNegativeMs(acc.totalQueueWaitSamples);
      return {
        batches: acc.batches,
        requests: acc.requests,
        splits: acc.splits,
        preSplits: acc.preSplits,
        splitRate:
          acc.requests > 0
            ? Number((acc.splits / acc.requests).toFixed(4))
            : null,
        sameSliceRetries: acc.sameSliceRetries,
        truncationRegroups: acc.truncationRegroups,
        avgLlmBatchMs:
          acc.llmCount > 0 ? Math.round(acc.llmMsSum / acc.llmCount) : null,
        p50LlmBatchMs: llmQ.p50,
        p90LlmBatchMs: llmQ.p90,
        p95LlmBatchMs: llmQ.p95,
        maxLlmBatchMs: llmQ.max,
        p50UpstreamLlmMs: upQ.p50,
        p95UpstreamLlmMs: upQ.p95,
        avgDispatchWaitMs: dispatchWaitQ.avg,
        p95DispatchWaitMs: dispatchWaitQ.p95,
        maxDispatchWaitMs: dispatchWaitQ.max,
        avgAdmissionWaitMs: admissionWaitQ.avg,
        p95AdmissionWaitMs: admissionWaitQ.p95,
        maxAdmissionWaitMs: admissionWaitQ.max,
        avgQueueWaitMs: totalQueueWaitQ.avg,
        p95QueueWaitMs: totalQueueWaitQ.p95,
        maxQueueWaitMs: totalQueueWaitQ.max,
        queueDeadlineTimeouts15m: acc.queueDeadlineTimeouts,
        longTailOver90sCount: llmQ.over90sCount,
        longTailOver120sCount: llmQ.over120sCount,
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
        settledTokens: acc.totalTokens,
        tokenSampleRequests: acc.tokenSampleRequests,
        avgTokensPerRequest:
          acc.tokenSampleRequests > 0
            ? Math.round(acc.totalTokens / acc.tokenSampleRequests)
            : null,
        avgInputTokensPerRequest:
          acc.tokenSampleRequests > 0
            ? Math.round(acc.inputTokens / acc.tokenSampleRequests)
            : null,
        avgOutputTokensPerRequest:
          acc.tokenSampleRequests > 0
            ? Math.round(acc.outputTokens / acc.tokenSampleRequests)
            : null,
        causes: acc.causes,
      };
    };
    const byKind = {
      backfill: formatKind(kindAccs.backfill),
      deep_analysis: formatKind(kindAccs.deep_analysis),
      duplicate_detection: formatKind(kindAccs.duplicate_detection),
      market_content: formatKind(kindAccs.market_content),
    };

    const overallLlmQuantiles = computeLatencyPercentiles(allLlmBatchSamples);
    const overallUpstreamQuantiles = computeLatencyPercentiles(allUpstreamSamples);
    let worstKind: FillerWorkloadKind | null = null;
    let worstKindP95 = -1;
    for (const k of FILLER_WORKLOAD_ORDER) {
      const score = byKind[k].p95LlmBatchMs ?? byKind[k].maxLlmBatchMs ?? -1;
      if (score > worstKindP95) {
        worstKindP95 = score;
        worstKind = k;
      }
    }
    let worstBucket: EnrichmentSizeBucket | null = null;
    let worstBucketP95 = -1;
    for (const b of ["short", "medium", "long", "ultra_long"] as const) {
      const score =
        sizeBucketStats[b].p95LlmBatchMs ?? sizeBucketStats[b].maxLlmBatchMs ?? -1;
      if (score > worstBucketP95) {
        worstBucketP95 = score;
        worstBucket = b;
      }
    }
    const longTailLatency15m = {
      windowSeconds: Math.round(FILLER_TIMING_WINDOW_MS / 1_000),
      governorEnabled: cfg.longTailGovernorEnabled,
      preSplitTargetMs: cfg.longTailPreSplitTargetMs,
      slowThresholdMs: cfg.longTailSlowThresholdMs,
      preSplitCount15m: preSplits15m,
      slowBatchTrimCount15m: slowBatchTrims15m,
      worstKind,
      worstBucket,
      llmBatchMs: overallLlmQuantiles,
      upstreamLlmMs: overallUpstreamQuantiles,
      byKind: {
        backfill: {
          llmBatchMs: computeLatencyPercentiles(kindAccs.backfill.llmSamples),
          upstreamLlmMs: computeLatencyPercentiles(kindAccs.backfill.upstreamSamples),
          preSplits: kindAccs.backfill.preSplits,
        },
        deep_analysis: {
          llmBatchMs: computeLatencyPercentiles(kindAccs.deep_analysis.llmSamples),
          upstreamLlmMs: computeLatencyPercentiles(kindAccs.deep_analysis.upstreamSamples),
          preSplits: kindAccs.deep_analysis.preSplits,
        },
        duplicate_detection: {
          llmBatchMs: computeLatencyPercentiles(
            kindAccs.duplicate_detection.llmSamples,
          ),
          upstreamLlmMs: computeLatencyPercentiles(
            kindAccs.duplicate_detection.upstreamSamples,
          ),
          preSplits: kindAccs.duplicate_detection.preSplits,
        },
        market_content: {
          llmBatchMs: computeLatencyPercentiles(kindAccs.market_content.llmSamples),
          upstreamLlmMs: computeLatencyPercentiles(
            kindAccs.market_content.upstreamSamples,
          ),
          preSplits: kindAccs.market_content.preSplits,
        },
      },
      byBucket: {
        short: {
          llmBatchMs: computeLatencyPercentiles(bucketAccs.short.llmSamples),
          upstreamLlmMs: computeLatencyPercentiles(bucketAccs.short.upstreamSamples),
          preSplits: bucketAccs.short.preSplits,
        },
        medium: {
          llmBatchMs: computeLatencyPercentiles(bucketAccs.medium.llmSamples),
          upstreamLlmMs: computeLatencyPercentiles(bucketAccs.medium.upstreamSamples),
          preSplits: bucketAccs.medium.preSplits,
        },
        long: {
          llmBatchMs: computeLatencyPercentiles(bucketAccs.long.llmSamples),
          upstreamLlmMs: computeLatencyPercentiles(bucketAccs.long.upstreamSamples),
          preSplits: bucketAccs.long.preSplits,
        },
        ultra_long: {
          llmBatchMs: computeLatencyPercentiles(bucketAccs.ultra_long.llmSamples),
          upstreamLlmMs: computeLatencyPercentiles(
            bucketAccs.ultra_long.upstreamSamples,
          ),
          preSplits: bucketAccs.ultra_long.preSplits,
        },
      },
    };

    const activeInFlightItems =
      this.inFlightItemIdsByKind.backfill.size +
      this.inFlightItemIdsByKind.deep_analysis.size +
      this.inFlightItemIdsByKind.duplicate_detection.size;
    const prefetchAttempts = prefetchHits15m + prefetchMisses15m;

    const queueWaitByKind15m = {
      backfill: {
        samples: kindAccs.backfill.totalQueueWaitSamples.length,
        avgDispatchWaitMs: byKind.backfill.avgDispatchWaitMs,
        p95DispatchWaitMs: byKind.backfill.p95DispatchWaitMs,
        maxDispatchWaitMs: byKind.backfill.maxDispatchWaitMs,
        avgAdmissionWaitMs: byKind.backfill.avgAdmissionWaitMs,
        p95AdmissionWaitMs: byKind.backfill.p95AdmissionWaitMs,
        maxAdmissionWaitMs: byKind.backfill.maxAdmissionWaitMs,
        avgTotalQueueWaitMs: byKind.backfill.avgQueueWaitMs,
        p95TotalQueueWaitMs: byKind.backfill.p95QueueWaitMs,
        maxTotalQueueWaitMs: byKind.backfill.maxQueueWaitMs,
        queueDeadlineTimeouts15m: byKind.backfill.queueDeadlineTimeouts15m,
      },
      deep_analysis: {
        samples: kindAccs.deep_analysis.totalQueueWaitSamples.length,
        avgDispatchWaitMs: byKind.deep_analysis.avgDispatchWaitMs,
        p95DispatchWaitMs: byKind.deep_analysis.p95DispatchWaitMs,
        maxDispatchWaitMs: byKind.deep_analysis.maxDispatchWaitMs,
        avgAdmissionWaitMs: byKind.deep_analysis.avgAdmissionWaitMs,
        p95AdmissionWaitMs: byKind.deep_analysis.p95AdmissionWaitMs,
        maxAdmissionWaitMs: byKind.deep_analysis.maxAdmissionWaitMs,
        avgTotalQueueWaitMs: byKind.deep_analysis.avgQueueWaitMs,
        p95TotalQueueWaitMs: byKind.deep_analysis.p95QueueWaitMs,
        maxTotalQueueWaitMs: byKind.deep_analysis.maxQueueWaitMs,
        queueDeadlineTimeouts15m: byKind.deep_analysis.queueDeadlineTimeouts15m,
      },
      duplicate_detection: {
        samples: kindAccs.duplicate_detection.totalQueueWaitSamples.length,
        avgDispatchWaitMs: byKind.duplicate_detection.avgDispatchWaitMs,
        p95DispatchWaitMs: byKind.duplicate_detection.p95DispatchWaitMs,
        maxDispatchWaitMs: byKind.duplicate_detection.maxDispatchWaitMs,
        avgAdmissionWaitMs: byKind.duplicate_detection.avgAdmissionWaitMs,
        p95AdmissionWaitMs: byKind.duplicate_detection.p95AdmissionWaitMs,
        maxAdmissionWaitMs: byKind.duplicate_detection.maxAdmissionWaitMs,
        avgTotalQueueWaitMs: byKind.duplicate_detection.avgQueueWaitMs,
        p95TotalQueueWaitMs: byKind.duplicate_detection.p95QueueWaitMs,
        maxTotalQueueWaitMs: byKind.duplicate_detection.maxQueueWaitMs,
        queueDeadlineTimeouts15m: byKind.duplicate_detection.queueDeadlineTimeouts15m,
      },
      market_content: {
        samples: kindAccs.market_content.totalQueueWaitSamples.length,
        avgDispatchWaitMs: byKind.market_content.avgDispatchWaitMs,
        p95DispatchWaitMs: byKind.market_content.p95DispatchWaitMs,
        maxDispatchWaitMs: byKind.market_content.maxDispatchWaitMs,
        avgAdmissionWaitMs: byKind.market_content.avgAdmissionWaitMs,
        p95AdmissionWaitMs: byKind.market_content.p95AdmissionWaitMs,
        maxAdmissionWaitMs: byKind.market_content.maxAdmissionWaitMs,
        avgTotalQueueWaitMs: byKind.market_content.avgQueueWaitMs,
        p95TotalQueueWaitMs: byKind.market_content.p95QueueWaitMs,
        maxTotalQueueWaitMs: byKind.market_content.maxQueueWaitMs,
        queueDeadlineTimeouts15m: byKind.market_content.queueDeadlineTimeouts15m,
      },
    };

    return {
      windowSeconds: Math.round(FILLER_TIMING_WINDOW_MS / 1_000),
      activeDispatchCount: this.activeDispatchCount,
      queuedDispatchWaiters: this.dispatchWaiters.length,
      activeInFlightItems,
      duplicateSkipsTotal: this.totalDuplicateSkips,
      avgCandidateFetchMs: fetchCount > 0 ? Math.round(fetchSum / fetchCount) : null,
      avgLlmBatchMs: llmCount > 0 ? Math.round(llmSum / llmCount) : null,
      avgUpstreamLlmMs:
        upstreamCount > 0 ? Math.round(upstreamSum / upstreamCount) : null,
      avgPersistMs: persistCount > 0 ? Math.round(persistSum / persistCount) : null,
      batchGapDefinition:
        "slot_release_to_next_dispatch_excluding_slot_wait" as const,
      avgBatchGapMs: gapCount > 0 ? Math.round(gapSum / gapCount) : null,
      maxBatchGapMs: gapCount > 0 ? maxGap : null,
      avgSlotWaitMs:
        slotWaitCount > 0 ? Math.round(slotWaitSum / slotWaitCount) : null,
      maxSlotWaitMs: slotWaitCount > 0 ? maxSlotWait : null,
      avgDispatchWaitMs:
        dispatchWaitCount > 0
          ? Math.round(dispatchWaitSum / dispatchWaitCount)
          : null,
      avgAdmissionWaitMs:
        admissionWaitCount > 0
          ? Math.round(admissionWaitSum / admissionWaitCount)
          : null,
      avgBatchInterCompletionMs:
        interCompletionCount > 0
          ? Math.round(interCompletionSum / interCompletionCount)
          : null,
      maxBatchInterCompletionMs:
        interCompletionCount > 0 ? maxInterCompletion : null,
      prefetchHits15m,
      prefetchMisses15m,
      prefetchHitRate15m:
        prefetchAttempts > 0
          ? Number((prefetchHits15m / prefetchAttempts).toFixed(4))
          : null,
      requests15m,
      splits15m,
      preSplits15m,
      slowBatchTrims15m,
      splitRate15m:
        requests15m > 0 ? Number((splits15m / requests15m).toFixed(4)) : null,
      sameSliceRetries15m,
      truncationRegroups15m,
      settledTokens15m,
      tokenSampleRequests15m,
      avgTokensPerRequest15m:
        tokenSampleRequests15m > 0
          ? Math.round(settledTokens15m / tokenSampleRequests15m)
          : null,
      avgInputTokensPerRequest15m:
        tokenSampleRequests15m > 0
          ? Math.round(inputTokens15m / tokenSampleRequests15m)
          : null,
      avgOutputTokensPerRequest15m:
        tokenSampleRequests15m > 0
          ? Math.round(outputTokens15m / tokenSampleRequests15m)
          : null,
      splitCauses15m,
      byKind,
      queueWaitByKind15m,
      sizeBucketStats,
      longTailLatency15m,
      adaptiveBucketCaps: this.adaptiveBucketCapsSnapshot(cfg, nowMs),
    };
  }

  /**
   * R14: 60-minute rolling observability window for tok/req, splitRate,
   * per-kind latency/queueWait, prefetch hit rate, and dispatch-gate deferrals.
   */
  private buildLongWindow60m(nowMs: number) {
    const cutoff = nowMs - FILLER_LONG_TIMING_WINDOW_MS;
    while (
      this.timingEvents.length > 0 &&
      this.timingEvents[0]!.atMs < cutoff
    ) {
      this.timingEvents.shift();
    }
    while (
      this.dispatchGateEvents.length > 0 &&
      this.dispatchGateEvents[0]!.atMs < cutoff
    ) {
      this.dispatchGateEvents.shift();
    }

    let requests60m = 0;
    let splits60m = 0;
    let preSplits60m = 0;
    let slowBatchTrims60m = 0;
    let settledTokens60m = 0;
    let inputTokens60m = 0;
    let outputTokens60m = 0;
    let tokenSampleRequests60m = 0;
    let prefetchHits60m = 0;
    let prefetchMisses60m = 0;
    let queueDeadlineTimeouts60m = 0;
    const splitCauses60m: Partial<Record<FillerSplitCause, number>> = {};

    type Kind60Acc = {
      batches: number;
      requests: number;
      splits: number;
      preSplits: number;
      totalTokens: number;
      inputTokens: number;
      outputTokens: number;
      tokenSampleRequests: number;
      llmSamples: number[];
      totalQueueWaitSamples: number[];
      queueDeadlineTimeouts: number;
    };
    const make60 = (): Kind60Acc => ({
      batches: 0,
      requests: 0,
      splits: 0,
      preSplits: 0,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      tokenSampleRequests: 0,
      llmSamples: [],
      totalQueueWaitSamples: [],
      queueDeadlineTimeouts: 0,
    });
    const kindAccs: Record<FillerWorkloadKind, Kind60Acc> = {
      backfill: make60(),
      deep_analysis: make60(),
      duplicate_detection: make60(),
      market_content: make60(),
    };

    for (const ev of this.timingEvents) {
      if (ev.atMs < cutoff) continue;
      if (ev.isPrefetchableFetch) {
        if (ev.prefetchHit) prefetchHits60m += 1;
        else prefetchMisses60m += 1;
      }
      requests60m += ev.requests;
      splits60m += ev.splits;
      preSplits60m += ev.preSplits;
      slowBatchTrims60m += ev.slowBatchTrims;
      settledTokens60m += ev.totalTokens;
      inputTokens60m += ev.inputTokens;
      outputTokens60m += ev.outputTokens;
      tokenSampleRequests60m += ev.tokenSampleRequests;
      queueDeadlineTimeouts60m += ev.queueDeadlineTimeouts;
      if (ev.splitCauses) {
        for (const cause of ev.splitCauses) {
          splitCauses60m[cause] = (splitCauses60m[cause] ?? 0) + 1;
        }
      }
      if (
        ev.isBatchCompletion ||
        ev.requests > 0 ||
        ev.splits > 0 ||
        ev.queueDeadlineTimeouts > 0
      ) {
        const ka = kindAccs[ev.kind];
        if (ev.isBatchCompletion) {
          ka.batches += 1;
          ka.totalQueueWaitSamples.push(ev.dispatchWaitMs + ev.admissionWaitMs);
        }
        ka.requests += ev.requests;
        ka.splits += ev.splits;
        ka.preSplits += ev.preSplits;
        ka.totalTokens += ev.totalTokens;
        ka.inputTokens += ev.inputTokens;
        ka.outputTokens += ev.outputTokens;
        ka.tokenSampleRequests += ev.tokenSampleRequests;
        ka.queueDeadlineTimeouts += ev.queueDeadlineTimeouts;
        if (ev.llmBatchMs > 0) ka.llmSamples.push(ev.llmBatchMs);
      }
    }

    const format60Kind = (acc: Kind60Acc) => {
      const llmQ = computeLatencyPercentiles(acc.llmSamples);
      const qwSorted = [...acc.totalQueueWaitSamples].sort((a, b) => a - b);
      const qwSum = qwSorted.reduce((sum, v) => sum + v, 0);
      return {
        batches: acc.batches,
        requests: acc.requests,
        splits: acc.splits,
        preSplits: acc.preSplits,
        splitRate:
          acc.requests > 0
            ? Number((acc.splits / acc.requests).toFixed(4))
            : null,
        settledTokens: acc.totalTokens,
        tokenSampleRequests: acc.tokenSampleRequests,
        avgTokensPerRequest:
          acc.tokenSampleRequests > 0
            ? Math.round(acc.totalTokens / acc.tokenSampleRequests)
            : null,
        avgInputTokensPerRequest:
          acc.tokenSampleRequests > 0
            ? Math.round(acc.inputTokens / acc.tokenSampleRequests)
            : null,
        avgOutputTokensPerRequest:
          acc.tokenSampleRequests > 0
            ? Math.round(acc.outputTokens / acc.tokenSampleRequests)
            : null,
        avgLlmBatchMs: llmQ.avg,
        p95LlmBatchMs: llmQ.p95,
        avgQueueWaitMs:
          qwSorted.length > 0 ? Math.round(qwSum / qwSorted.length) : null,
        p95QueueWaitMs:
          qwSorted.length > 0
            ? Math.round(
                qwSorted[
                  Math.min(
                    qwSorted.length - 1,
                    Math.max(0, Math.ceil(qwSorted.length * 0.95) - 1),
                  )
                ]!,
              )
            : null,
        maxQueueWaitMs:
          qwSorted.length > 0
            ? Math.round(qwSorted[qwSorted.length - 1]!)
            : null,
        queueDeadlineTimeouts60m: acc.queueDeadlineTimeouts,
      };
    };

    const prefetchAttempts60m = prefetchHits60m + prefetchMisses60m;
    const windowSeconds = Math.round(FILLER_LONG_TIMING_WINDOW_MS / 1_000);
    const earliestTimingAtMs =
      this.timingEvents.length > 0 ? this.timingEvents[0]!.atMs : nowMs;
    const windowOriginMs = Math.min(this.processStartedAtMs, earliestTimingAtMs);
    const windowActualMs = Math.max(
      1_000,
      Math.min(FILLER_LONG_TIMING_WINDOW_MS, Math.max(0, nowMs - windowOriginMs)),
    );
    const windowActualSeconds = Number((windowActualMs / 1_000).toFixed(1));
    const isFullWindow = windowActualMs >= FILLER_LONG_TIMING_WINDOW_MS - 1_000;
    const inMemorySettledRatePerDay60m =
      settledTokens60m > 0
        ? Math.round((settledTokens60m / windowActualMs) * 86_400_000)
        : null;
    const currentQuotaState: GatewayQuotaState =
      typeof this.gateway.tokenBucketSnapshot === "function"
        ? this.gateway.tokenBucketSnapshot(nowMs).quotaState
        : "normal";
    const slotUtil60m =
      typeof this.gateway.globalAdmission?.slotUtilizationSnapshot ===
      "function"
        ? this.gateway.globalAdmission.slotUtilizationSnapshot(
            nowMs,
            currentQuotaState,
            FILLER_LONG_TIMING_WINDOW_MS,
          )
        : null;
    const dbSustained60m =
      this.lastDbSustained60m &&
      nowMs - this.lastDbSustained60m.updatedAtMs <= 10 * 60_000
        ? {
            windowActualSeconds: this.lastDbSustained60m.windowActualSeconds,
            settledTokens: this.lastDbSustained60m.settledTokens,
            requests: this.lastDbSustained60m.requests,
            avgTokensPerRequest: this.lastDbSustained60m.avgTokensPerRequest,
            settledRatePerDay: this.lastDbSustained60m.settledRatePerDay,
            crossRestartBacked: true as const,
          }
        : null;

    return {
      windowSeconds,
      windowActualSeconds,
      isFullWindow,
      utilizationRatio60m: slotUtil60m?.utilizationRatio ?? null,
      avgConcurrency60m: slotUtil60m?.avgConcurrency ?? null,
      inMemorySettledRatePerDay60m,
      dbSustained60m,
      requests60m,
      splits60m,
      preSplits60m,
      slowBatchTrims60m,
      splitRate60m:
        requests60m > 0 ? Number((splits60m / requests60m).toFixed(4)) : null,
      settledTokens60m,
      inputTokens60m,
      outputTokens60m,
      tokenSampleRequests60m,
      avgTokensPerRequest60m:
        tokenSampleRequests60m > 0
          ? Math.round(settledTokens60m / tokenSampleRequests60m)
          : null,
      avgInputTokensPerRequest60m:
        tokenSampleRequests60m > 0
          ? Math.round(inputTokens60m / tokenSampleRequests60m)
          : null,
      avgOutputTokensPerRequest60m:
        tokenSampleRequests60m > 0
          ? Math.round(outputTokens60m / tokenSampleRequests60m)
          : null,
      splitCauses60m,
      prefetchHits60m,
      prefetchMisses60m,
      prefetchHitRate60m:
        prefetchAttempts60m > 0
          ? Number((prefetchHits60m / prefetchAttempts60m).toFixed(4))
          : null,
      queueDeadlineTimeouts60m,
      dispatchGateDeferredCount60m: this.dispatchGateEvents.length,
      byKind: {
        backfill: format60Kind(kindAccs.backfill),
        deep_analysis: format60Kind(kindAccs.deep_analysis),
        duplicate_detection: format60Kind(kindAccs.duplicate_detection),
        market_content: format60Kind(kindAccs.market_content),
      },
    };
  }

  private evaluateLiveSustainedGuard(params: {
    cfg: FillerConfig;
    nowMs: number;
    quotaState: GatewayQuotaState;
    hasPendingWork: boolean;
    longWindow60m?: ReturnType<AiFillerService["buildLongWindow60m"]>;
  }): SustainedGuardDecision {
    const longWindow = params.longWindow60m ?? this.buildLongWindow60m(params.nowMs);
    const recent429Count =
      typeof this.gateway.globalAdmission?.recentRateLimitCount === "function"
        ? this.gateway.globalAdmission.recentRateLimitCount(params.nowMs)
        : 0;
    const runStats = this.buildTodayRunStats(new Date(params.nowMs));
    const preferredRatePerDay =
      longWindow.dbSustained60m?.settledRatePerDay ??
      (longWindow.windowActualSeconds >= 300
        ? longWindow.inMemorySettledRatePerDay60m
        : null);
    const preferredAvgTokReq =
      longWindow.avgTokensPerRequest60m ??
      longWindow.dbSustained60m?.avgTokensPerRequest ??
      null;
    const preferredWindowActualSeconds = Math.max(
      longWindow.windowActualSeconds,
      longWindow.dbSustained60m?.windowActualSeconds ?? 0,
    );
    const evaluated = evaluateSustainedThroughputGuard({
      enabled: params.cfg.sustainedGuardEnabled,
      nowMs: params.nowMs,
      sustainedBelowSinceMs: this.sustainedBelowSinceMs,
      quotaState: params.quotaState,
      windowActualSeconds: preferredWindowActualSeconds,
      ratePerDay: preferredRatePerDay,
      utilRatio60m: longWindow.utilizationRatio60m,
      avgTokPerReq60m: preferredAvgTokReq,
      splitRate60m: longWindow.splitRate60m,
      successRate: runStats.todayRunStatsSummary.successRate,
      recent429Count,
      hasPendingWork: params.hasPendingWork,
      minRatePerDay: params.cfg.sustainedMinRatePerDay,
      minUtilRatio: params.cfg.sustainedMinUtilRatio,
      minTokPerReq: params.cfg.sustainedMinTokPerReq,
      degradeDurationMs: params.cfg.sustainedDegradeDurationMs,
    });
    this.sustainedBelowSinceMs = evaluated.nextSustainedBelowSinceMs;
    return evaluated.decision;
  }

  private evaluateLiveConcurrencyCapBatchBoost(params: {
    cfg: FillerConfig;
    nowMs: number;
    quotaState: GatewayQuotaState;
    effectiveBgConcurrency: number;
    learnedConcurrencyCap: number | null;
    cooldownActive: boolean;
    cycleTiming15m?: ReturnType<AiFillerService["buildCycleTiming15m"]>;
  }): ConcurrencyCapBatchBoostDecision {
    const cycleTiming =
      params.cycleTiming15m ?? this.buildCycleTiming15m(params.nowMs, params.cfg);
    const runStats = this.buildTodayRunStats(new Date(params.nowMs));
    const attemptsToday =
      runStats.todayRunStatsSummary.processed +
      runStats.todayRunStatsSummary.failed;
    // R32: snapshot cumulative counters (throttled) and prefer the rolling
    // 15m success rate; UTC-day cumulative kept as fallback/rollback.
    const lastSnap = this.boostSrSnapshots[this.boostSrSnapshots.length - 1];
    if (!lastSnap || params.nowMs - lastSnap.atMs >= 20_000) {
      this.boostSrSnapshots.push({
        atMs: params.nowMs,
        processed: runStats.todayRunStatsSummary.processed,
        failed: runStats.todayRunStatsSummary.failed,
      });
      while (
        this.boostSrSnapshots.length > 0 &&
        this.boostSrSnapshots[0]!.atMs < params.nowMs - 20 * 60_000
      ) {
        this.boostSrSnapshots.shift();
      }
    }
    const windowSr = params.cfg.boostSrWindowEnabled
      ? computeWindowSuccessRate(this.boostSrSnapshots, params.nowMs)
      : null;
    return evaluateConcurrencyCapBatchBoost({
      cfg: params.cfg,
      effectiveBgConcurrency: params.effectiveBgConcurrency,
      learnedConcurrencyCap: params.learnedConcurrencyCap,
      quotaState: params.quotaState,
      cooldownActive: params.cooldownActive,
      splitRate15m: cycleTiming.splitRate15m,
      requests15m: cycleTiming.requests15m,
      successRate:
        windowSr?.successRate ?? runStats.todayRunStatsSummary.successRate,
      successRateSource: windowSr
        ? "window15m"
        : runStats.todayRunStatsSummary.successRate === null
          ? null
          : "today",
      attemptsToday,
      upstreamP95Ms: cycleTiming.longTailLatency15m.upstreamLlmMs.p95,
      latencySamples15m: cycleTiming.longTailLatency15m.upstreamLlmMs.count,
      pacingIntervalMs: params.cfg.dispatchPacingAwareGateEnabled
        ? this.liveAdmissionState(
            params.quotaState,
            params.nowMs,
            params.effectiveBgConcurrency,
          ).pacingIntervalMs
        : 0,
    });
  }

  private buildDispatchGateSnapshot(
    cfg: FillerConfig,
    nowMs: number,
    quotaState: GatewayQuotaState,
    effectiveBgConcurrency: number,
  ) {
    const cutoff15m = nowMs - FILLER_TIMING_WINDOW_MS;
    const cutoff60m = nowMs - FILLER_LONG_TIMING_WINDOW_MS;
    while (
      this.dispatchGateEvents.length > 0 &&
      this.dispatchGateEvents[0]!.atMs < cutoff60m
    ) {
      this.dispatchGateEvents.shift();
    }
    while (
      this.deferAlignEvents.length > 0 &&
      this.deferAlignEvents[0]!.atMs < cutoff60m
    ) {
      this.deferAlignEvents.shift();
    }
    let deferredCount15m = 0;
    const deferredByReason15m: Partial<Record<FillerDispatchGateReason, number>> =
      {};
    for (const ev of this.dispatchGateEvents) {
      if (ev.atMs >= cutoff15m) {
        deferredCount15m += 1;
        deferredByReason15m[ev.reason] =
          (deferredByReason15m[ev.reason] ?? 0) + 1;
      }
    }
    let deferAlignedHits15m = 0;
    let deferAlignedTimeouts15m = 0;
    let deferAlignWaitSum15m = 0;
    let deferAlignTotal15m = 0;
    for (const ev of this.deferAlignEvents) {
      if (ev.atMs >= cutoff15m) {
        deferAlignTotal15m += 1;
        deferAlignWaitSum15m += ev.waitMs;
        if (ev.aligned) deferAlignedHits15m += 1;
        else deferAlignedTimeouts15m += 1;
      }
    }
    const decision = this.evaluateLiveDispatchGate(
      cfg,
      quotaState,
      effectiveBgConcurrency,
      nowMs,
    );
    return {
      enabled: cfg.dispatchGateEnabled,
      queueBuffer: cfg.dispatchQueueBuffer,
      ...decision,
      deferredCount15m,
      deferredCount60m: this.dispatchGateEvents.length,
      deferredByReason15m,
      deferAlignEnabled: cfg.deferAlignEnabled,
      deferAlignWaitMs: cfg.deferAlignWaitMs,
      deferAlignMaxWaiters: cfg.deferAlignMaxWaiters,
      activeDeferAlignWaiters: this.activeDeferAlignWaiters,
      deferAlignedHits15m,
      deferAlignedTimeouts15m,
      avgDeferAlignWaitMs15m:
        deferAlignTotal15m > 0
          ? Math.round(deferAlignWaitSum15m / deferAlignTotal15m)
          : null,
      prefetchAdvanceEnabled: cfg.prefetchAdvanceEnabled,
      prefetchQueueDepthTarget: cfg.prefetchQueueDepth,
      prefetchQueueDepths: {
        backfill: this.prefetchedEnrichmentQueues.backfill.length,
        deep_analysis: this.prefetchedEnrichmentQueues.deep_analysis.length,
        duplicate_detection: this.prefetchedDuplicateQueue.length,
      },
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

  private peekNextAutoKinds(
    cfg: FillerConfig,
    count = 2,
  ): FillerWorkloadKind[] {
    const ring = buildWeightedRotationRing(cfg.rotationWeights, cfg.switches);
    if (ring.length === 0) return [];
    const seen = new Set<FillerWorkloadKind>();
    const upcoming: FillerWorkloadKind[] = [];
    const limit = Math.min(ring.length, Math.max(1, count * 2));
    for (let offset = 0; offset < limit && upcoming.length < count; offset += 1) {
      const kind = ring[(this.autoRotationCursor + offset) % ring.length]!;
      if (!seen.has(kind)) {
        seen.add(kind);
        upcoming.push(kind);
      }
    }
    return upcoming;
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
    let recentWindowRequests = 0;
    for (const row of recentTaskRuns as Array<{
      task: string;
      status?: string | null;
      _sum?: {
        quotaReservation?: number | null;
        inputTokens?: number | null;
        outputTokens?: number | null;
      };
      _count?: { _all?: number };
    }>) {
      if (!FILLER_AI_TASK_SET.has(row.task)) continue;
      const reserved = Number(row._sum?.quotaReservation ?? 0);
      const measured =
        Number(row._sum?.inputTokens ?? 0) + Number(row._sum?.outputTokens ?? 0);
      const reqCount = Number(row._count?._all ?? 0);
      const status = row.status ?? "succeeded";
      if (status === "failed") {
        if (measured > 0) {
          recentWindowSettledTokens += Math.min(reserved, measured);
          recentWindowRequests += reqCount;
        }
      } else if (status !== "running" && status !== "cached") {
        recentWindowSettledTokens += reserved;
        recentWindowRequests += reqCount;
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
    this.lastDbSustained60m = {
      updatedAtMs: now.getTime(),
      windowActualSeconds: Number((effectiveRecentWindowMs / 1_000).toFixed(1)),
      settledTokens: recentWindowSettledTokens,
      requests: recentWindowRequests,
      avgTokensPerRequest:
        recentWindowRequests > 0
          ? Math.round(recentWindowSettledTokens / recentWindowRequests)
          : null,
      settledRatePerDay,
    };

    const totalMarketTargets = MARKET_CONTENT_SEGMENTS.length * 2;
    const processedMarketTargets = Math.min(
      totalMarketTargets,
      priceGuidesToday + weeklyReportsThisWeek,
    );
    const backfillProcessed = Math.max(0, publicTotal - backfillRemaining);
    const deepAnalysisRemaining = Math.max(0, publicTotal - deepAnalysisDone);
    const duplicateRemaining = Math.max(0, publicTotal - duplicateDone);

    const poisonTail = await this.buildPoisonTailStatus({
      now,
      cfg,
      backfillRemaining,
      deepRemaining: deepAnalysisRemaining,
      publicWhere,
    });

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
    let rateLimitRecovery:
      | ReturnType<
          NonNullable<AiGatewayService["globalAdmission"]>["effectiveLimits"]
        >["rateLimitRecovery"]
      | null = null;
    let rampState:
      | ReturnType<
          NonNullable<AiGatewayService["globalAdmission"]>["effectiveLimits"]
        >["rampState"]
      | null = null;
    let concurrencyCap:
      | ReturnType<
          NonNullable<AiGatewayService["globalAdmission"]>["effectiveLimits"]
        >["concurrencyCap"]
      | null = null;
    let tpmPacing: ReturnType<
      NonNullable<AiGatewayService["globalAdmission"]>["tpmPacingSnapshot"]
    > | null = null;
    let cooldownActive = false;
    let dispatchBurst15m: ReturnType<
      NonNullable<AiGatewayService["globalAdmission"]>["burstMetricsSnapshot"]
    > | null = null;
    let slotUtilization15m: ReturnType<
      NonNullable<AiGatewayService["globalAdmission"]>["slotUtilizationSnapshot"]
    > | null = null;
    if (typeof this.gateway.globalAdmission?.effectiveLimits === "function") {
      this.syncAdmissionFromOpsSwitches(opsSwitches);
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
      rateLimitRecovery = admissionLimits.rateLimitRecovery ?? null;
      rampState = admissionLimits.rampState ?? null;
      concurrencyCap = admissionLimits.concurrencyCap ?? null;
      cooldownActive = rateLimitRecovery?.stage === "cooldown";
      if (
        typeof this.gateway.globalAdmission.slotUtilizationSnapshot ===
        "function"
      ) {
        slotUtilization15m = this.gateway.globalAdmission.slotUtilizationSnapshot(
          nowMs,
          currentQuotaState,
        );
      }
      if (
        typeof this.gateway.globalAdmission.burstMetricsSnapshot === "function"
      ) {
        dispatchBurst15m =
          this.gateway.globalAdmission.burstMetricsSnapshot(nowMs);
      }
      if (typeof this.gateway.globalAdmission.tpmPacingSnapshot === "function") {
        tpmPacing = this.gateway.globalAdmission.tpmPacingSnapshot(nowMs);
      }
    }
    const gatewayDeadlineBudget =
      typeof this.gateway.deadlineBudgetSnapshot === "function"
        ? this.gateway.deadlineBudgetSnapshot(nowMs)
        : null;
    const deadlineBudget = {
      ...(gatewayDeadlineBudget ?? {
        windowSeconds: 900,
        splitEnabled: opsSwitches.deadlineBudgetSplitEnabled,
        defaultQueueWaitBudgetMs: 90_000,
        realtimeQueueWaitBudgetMs: 15_000,
        executionHeadroomMs: 15_000,
        totalDeadlineCeilingMs: 330_000,
        samples15m: 0,
        refreshedExecutionDeadlines15m: 0,
        queueDeadlineTimeouts15m: 0,
        executionDeadlineTimeouts15m: 0,
        avgQueueWaitMs: null,
        p95QueueWaitMs: null,
        maxQueueWaitMs: null,
        avgExecutionBudgetMs: null,
        avgExecutionUsedMs: null,
        avgExecutionBudgetUtilization: null,
      }),
      tierExecutionBudgetsMs: {
        short: cfg.timeoutShortMs,
        medium: cfg.timeoutMediumMs,
        heavy: cfg.timeoutHeavyMs,
        duplicate: cfg.timeoutDupMs,
      },
    };
    const cycleTiming15m = this.buildCycleTiming15m(nowMs, cfg);
    const longWindow60m = this.buildLongWindow60m(nowMs);
    const currentQuotaStateForGate: GatewayQuotaState =
      typeof this.gateway.tokenBucketSnapshot === "function"
        ? this.gateway.tokenBucketSnapshot(nowMs).quotaState
        : "normal";
    const dispatchGate = this.buildDispatchGateSnapshot(
      cfg,
      nowMs,
      currentQuotaStateForGate,
      effectiveBgConcurrency,
    );
    const zeroIdleReasons15m = slotUtilization15m?.zeroIdleReasons ?? null;
    const hasPendingWork =
      backfillRemaining + deepAnalysisRemaining + duplicateRemaining > 0;
    const sustainedGuard = this.evaluateLiveSustainedGuard({
      cfg,
      nowMs,
      quotaState: currentQuotaStateForGate,
      hasPendingWork,
      longWindow60m,
    });
    const batchBoost = this.evaluateLiveConcurrencyCapBatchBoost({
      cfg,
      nowMs,
      quotaState: currentQuotaStateForGate,
      effectiveBgConcurrency,
      learnedConcurrencyCap: concurrencyCap?.learnedConcurrencyCap ?? null,
      cooldownActive,
      cycleTiming15m,
    });
    const fillerWarmupMs =
      this.firstDispatchAtMs > 0
        ? Math.max(0, this.firstDispatchAtMs - this.processStartedAtMs)
        : Math.max(0, nowMs - this.processStartedAtMs);
    const warmup = {
      processStartedAt: new Date(this.processStartedAtMs).toISOString(),
      firstDispatchAt:
        this.firstDispatchAtMs > 0
          ? new Date(this.firstDispatchAtMs).toISOString()
          : null,
      warmupDurationSeconds: Number((fillerWarmupMs / 1_000).toFixed(2)),
      admissionWarmupSeconds: slotUtilization15m?.startupWarmupSeconds ?? null,
      startupPrefetchEnabled: cfg.startupWarmupPrefetchEnabled,
      startupPrefetchTriggered: this.startupPrefetchTriggered,
      startupPrefetchReadyAt:
        this.startupPrefetchReadyAtMs > 0
          ? new Date(this.startupPrefetchReadyAtMs).toISOString()
          : null,
    };

    const staggerCutoff15m = nowMs - FILLER_TIMING_WINDOW_MS;
    while (
      this.batchStaggerEvents.length > 0 &&
      this.batchStaggerEvents[0]!.atMs < staggerCutoff15m
    ) {
      this.batchStaggerEvents.shift();
    }
    let staggeredBatches15m = 0;
    let asymmetricPreSplits15m = 0;
    for (const ev of this.batchStaggerEvents) {
      if (ev.kind === "pack_stagger") staggeredBatches15m += 1;
      else asymmetricPreSplits15m += 1;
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
      learnedConcurrencyCap: concurrencyCap?.learnedConcurrencyCap ?? null,
      capReason: concurrencyCap?.capReason ?? null,
      capUntil: concurrencyCap?.capUntil ?? null,
      probeState: concurrencyCap?.probeState ?? "inactive",
      concurrencyCap,
      tpmPacing,
      batchBoostActive: batchBoost.batchBoostActive,
      batchBoost,
      rateLimitRecovery,
      rampState,
      dispatchBurst15m,
      batchStagger: {
        enabled: cfg.batchStaggerEnabled,
        sizeDelta: cfg.batchStaggerSizeDelta,
        targetJitterMs: cfg.batchStaggerTargetJitterMs,
        staggeredBatches15m,
        asymmetricPreSplits15m,
      },
      deadlineBudget,
      longTailLatency15m: cycleTiming15m.longTailLatency15m,
      backfillTailGovernor: {
        enabled: cfg.backfillTailGovernorEnabled,
        preSplitTargetMs: cfg.backfillPreSplitTargetMs,
        predictedOutputTokenTarget: cfg.backfillPredictedOutputTokenTarget,
      },
      deepRecheck: {
        enabled: cfg.deepRecheckEnabled,
        minAgeMs: cfg.deepRecheckMinAgeMs,
      },
      poisonTail,
      warmup,
      sustainedGuard,
      dispatchGate,
      queueWaitByKind15m: cycleTiming15m.queueWaitByKind15m,
      zeroIdleReasons15m,
      longWindow60m,
      slotUtilization15m,
      cycleTiming15m,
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
    const baseEffectiveBatchConcurrency =
      quotaState === "degraded"
        ? 1
        : Math.max(1, Math.min(cfg.batchConcurrency, bgConcurrencyCeiling));
    const useSyntheticNow = options.now !== undefined;
    const currentNow = () => (useSyntheticNow ? effectiveNow : new Date());
    const cycleNowMs = currentNow().getTime();

    // R14/R15: Cycle-entry dispatch gate aligned with live effectiveBgConcurrency +
    // external occupancy + queue-wait budget. When slot_queue_full hits and
    // deferAlignEnabled is on, wait event-driven on slot release (default <=5s)
    // before deferring so freed slots fill in <1ms instead of waiting up to 6s.
    let entryDispatchGate = this.evaluateLiveDispatchGate(
      cfg,
      quotaState,
      baseEffectiveBatchConcurrency,
      cycleNowMs,
    );
    if (
      !entryDispatchGate.allowed &&
      entryDispatchGate.reason === "slot_queue_full" &&
      cfg.deferAlignEnabled &&
      !useSyntheticNow &&
      this.activeDeferAlignWaiters < cfg.deferAlignMaxWaiters
    ) {
      const alignStartMs = Date.now();
      this.activeDeferAlignWaiters += 1;
      try {
        await this.waitForSlotRelease(cfg.deferAlignWaitMs);
      } finally {
        this.activeDeferAlignWaiters = Math.max(
          0,
          this.activeDeferAlignWaiters - 1,
        );
      }
      const alignEndMs = Date.now();
      entryDispatchGate = this.evaluateLiveDispatchGate(
        cfg,
        quotaState,
        baseEffectiveBatchConcurrency,
        alignEndMs,
      );
      this.recordDeferAlignEvent(
        alignEndMs,
        entryDispatchGate.allowed,
        alignEndMs - alignStartMs,
      );
    }
    if (!entryDispatchGate.allowed) {
      const deferNowMs = currentNow().getTime();
      this.recordDispatchGateDeferred(entryDispatchGate.reason, deferNowMs);
      this.gateway.globalAdmission?.recordIdleHint?.(
        "dispatch_gate_deferred",
        deferNowMs,
        deferNowMs + 1_000,
      );
      // R14: no prefetch warming on deferral — saturated slots mean DB scans
      // would only build stale queues; next admitted cycle prefetches.
      return {
        kind: requestedKind,
        skipped: `dispatch_gate_${entryDispatchGate.reason}`,
        quotaState,
        processed: 0,
        failed: 0,
        splits: 0,
        requests: 0,
        interrupted: false,
        details: {
          dispatchGate: {
            ...entryDispatchGate,
            suggestedRetryMs: cfg.deferAlignEnabled
              ? Math.min(2_000, cfg.deferAlignWaitMs)
              : 6_000,
          },
        },
      };
    }

    // R15/R16b: Evaluate 60m sustained throughput guard + effBg=2 batch compensation.
    const cycleEvalNowMs = currentNow().getTime();
    const sustainedGuard = this.evaluateLiveSustainedGuard({
      cfg,
      nowMs: cycleEvalNowMs,
      quotaState,
      hasPendingWork: true,
    });
    const liveLimitsForBoost =
      typeof this.gateway.globalAdmission?.effectiveLimits === "function"
        ? this.gateway.globalAdmission.effectiveLimits(quotaState, cycleEvalNowMs)
        : null;
    const batchBoost = this.evaluateLiveConcurrencyCapBatchBoost({
      cfg,
      nowMs: cycleEvalNowMs,
      quotaState,
      effectiveBgConcurrency: entryDispatchGate.liveEffectiveBg,
      learnedConcurrencyCap:
        liveLimitsForBoost?.concurrencyCap?.learnedConcurrencyCap ?? null,
      // Reaching here means the entry gate passed, i.e. no admission cooldown deferral.
      cooldownActive: entryDispatchGate.reason === "cooldown_active",
    });
    const sustainedCfg: FillerConfig = sustainedGuard.boostActive
      ? {
          ...cfg,
          backfillPreSplitTargetMs: Math.min(
            Math.max(cfg.backfillPreSplitTargetMs, cfg.longTailPreSplitTargetMs - 3_000),
            cfg.backfillPreSplitTargetMs +
              sustainedGuard.backfillPreSplitTargetBoostMs,
          ),
          backfillPredictedOutputTokenTarget: Math.min(
            8_800,
            cfg.backfillPredictedOutputTokenTarget +
              sustainedGuard.backfillOutputTargetBoostTokens,
          ),
          deepShortBatchMax: Math.min(
            18,
            cfg.deepShortBatchMax + sustainedGuard.deepShortCapBoostItems,
          ),
          deepAnalysisBatchSize: Math.min(
            18,
            Math.max(
              cfg.deepAnalysisBatchSize,
              cfg.deepShortBatchMax + sustainedGuard.deepShortCapBoostItems,
            ),
          ),
        }
      : cfg;
    const effectiveCfg: FillerConfig = applyConcurrencyCapBatchBoostToConfig(
      sustainedCfg,
      batchBoost,
    );

    const effectiveBatchConcurrency = Math.max(
      1,
      Math.min(baseEffectiveBatchConcurrency, entryDispatchGate.liveEffectiveBg),
    );
    const cycleStartedMs = Date.now();
    const cycleDeadlineMs = cycleStartedMs + cfg.cycleTimeBudgetMs;
    const boundedShouldContinue = () =>
      (options.shouldContinue ? options.shouldContinue() : true) &&
      Date.now() < cycleDeadlineMs;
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
          effectiveCfg,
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

    const noWorkNow = currentNow();
    this.lastCycleAt = noWorkNow.toISOString();
    this.gateway.globalAdmission?.recordIdleHint?.(
      "no_pending_work",
      Math.max(0, noWorkNow.getTime() - 1_000),
      noWorkNow.getTime(),
    );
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

  private async buildPoisonTailStatus(input: {
    now: Date;
    cfg: FillerConfig;
    backfillRemaining: number;
    deepRemaining: number;
    publicWhere: Prisma.ItemWhereInput;
  }) {
    const { now, cfg, backfillRemaining, deepRemaining, publicWhere } = input;
    const tier1Ms = Math.max(
      cfg.failureCooldownMs,
      cfg.poisonTailTier1CooldownMs,
    );
    const tier2Ms = Math.max(tier1Ms, cfg.poisonTailTier2CooldownMs);

    const canFindItems = typeof this.prisma.item?.findMany === "function";
    const canFindCls =
      typeof this.prisma.itemClassification?.findMany === "function";

    const shouldSampleBackfill =
      backfillRemaining > 0 &&
      backfillRemaining <= POISON_TAIL_STATUS_SAMPLE_LIMIT &&
      canFindItems &&
      canFindCls;
    const shouldSampleDeep =
      deepRemaining > 0 &&
      deepRemaining <= POISON_TAIL_STATUS_SAMPLE_LIMIT &&
      canFindItems &&
      canFindCls;

    let backfillCoolingCount: number | null =
      backfillRemaining === 0 ? 0 : null;
    let backfillParkedCount: number | null =
      backfillRemaining === 0 ? 0 : null;
    let deepCoolingCount: number | null = deepRemaining === 0 ? 0 : null;
    let deepParkedCount: number | null = deepRemaining === 0 ? 0 : null;

    if (shouldSampleBackfill || shouldSampleDeep) {
      const [bfRows, deepRows] = await Promise.all([
        shouldSampleBackfill
          ? (this.prisma.item
              .findMany({
                where: {
                  ...backfillNeedsWorkWhere(),
                  classifications: {
                    none: { classifierType: FILLER_CLASSIFIER_TYPES.backfill },
                  },
                },
                select: { id: true },
                take: POISON_TAIL_STATUS_SAMPLE_LIMIT,
              })
              .catch(() => null) as Promise<Array<{ id: string }> | null>)
          : Promise.resolve(null),
        shouldSampleDeep
          ? (this.prisma.item
              .findMany({
                where: {
                  ...publicWhere,
                  classifications: {
                    none: {
                      classifierType: FILLER_CLASSIFIER_TYPES.deep_analysis,
                    },
                  },
                },
                select: { id: true },
                take: POISON_TAIL_STATUS_SAMPLE_LIMIT,
              })
              .catch(() => null) as Promise<Array<{ id: string }> | null>)
          : Promise.resolve(null),
      ]);

      const bfIds = Array.isArray(bfRows) ? bfRows.map((r) => r.id) : [];
      const deepIds = Array.isArray(deepRows) ? deepRows.map((r) => r.id) : [];
      const unionIds = [...new Set([...bfIds, ...deepIds])];

      if (unionIds.length > 0) {
        const maxWindowMs = cfg.poisonTailEnabled
          ? tier2Ms
          : cfg.failureCooldownMs;
        const maxWindowCutoff = new Date(now.getTime() - maxWindowMs);
        const markers = (await this.prisma.itemClassification
          .findMany({
            where: {
              itemId: { in: unionIds },
              classifierType: {
                in: [
                  FILLER_FAILURE_CLASSIFIER_TYPES.backfill,
                  FILLER_FAILURE_CLASSIFIER_TYPES.deep_analysis,
                ],
              },
              createdAt: { gte: maxWindowCutoff },
            },
            select: {
              itemId: true,
              classifierType: true,
              createdAt: true,
              result: true,
            },
          })
          .catch(() => null)) as Array<{
          itemId: string;
          classifierType: string;
          createdAt: Date;
          result?: unknown;
        }> | null;

        if (Array.isArray(markers)) {
          const byKey = new Map<
            string,
            Array<{ createdAt: Date; result?: unknown }>
          >();
          for (const row of markers) {
            const key = `${row.classifierType}:${row.itemId}`;
            const list = byKey.get(key) ?? [];
            list.push({ createdAt: row.createdAt, result: row.result });
            byKey.set(key, list);
          }

          if (shouldSampleBackfill && Array.isArray(bfRows)) {
            let cooling = 0;
            let parked = 0;
            for (const id of bfIds) {
              const state = classifyPoisonTailItemState(
                byKey.get(`${FILLER_FAILURE_CLASSIFIER_TYPES.backfill}:${id}`) ??
                  [],
                now,
                cfg,
              );
              if (state === "parked") {
                cooling += 1;
                parked += 1;
              } else if (state === "cooling") {
                cooling += 1;
              }
            }
            backfillCoolingCount = cooling;
            backfillParkedCount = parked;
          }

          if (shouldSampleDeep && Array.isArray(deepRows)) {
            let cooling = 0;
            let parked = 0;
            for (const id of deepIds) {
              const state = classifyPoisonTailItemState(
                byKey.get(
                  `${FILLER_FAILURE_CLASSIFIER_TYPES.deep_analysis}:${id}`,
                ) ?? [],
                now,
                cfg,
              );
              if (state === "parked") {
                cooling += 1;
                parked += 1;
              } else if (state === "cooling") {
                cooling += 1;
              }
            }
            deepCoolingCount = cooling;
            deepParkedCount = parked;
          }
        }
      } else {
        if (shouldSampleBackfill && Array.isArray(bfRows)) {
          backfillCoolingCount = 0;
          backfillParkedCount = 0;
        }
        if (shouldSampleDeep && Array.isArray(deepRows)) {
          deepCoolingCount = 0;
          deepParkedCount = 0;
        }
      }
    }

    const coolingCount =
      backfillCoolingCount !== null && deepCoolingCount !== null
        ? backfillCoolingCount + deepCoolingCount
        : null;
    const sampled = coolingCount !== null;
    const parkedCount =
      backfillParkedCount !== null && deepParkedCount !== null
        ? backfillParkedCount + deepParkedCount
        : null;

    return {
      enabled: cfg.poisonTailEnabled,
      retryLoadShedEnabled: cfg.poisonRetryLoadShedEnabled,
      escalateThreshold: DEFAULT_FILLER_POISON_TAIL_ESCALATE_THRESHOLD,
      parkThreshold: DEFAULT_FILLER_POISON_TAIL_PARK_THRESHOLD,
      cooldownLadderMs: {
        base: cfg.failureCooldownMs,
        tier1: tier1Ms,
        tier2: tier2Ms,
      },
      retryLoadShed: {
        batchMax: cfg.poisonRetryBatchMax,
        descMaxChars: cfg.poisonRetryDescMaxChars,
      },
      backfillRemaining,
      deepRemaining,
      coolingCount,
      parkedCount,
      backfillCoolingCount,
      backfillParkedCount,
      backfillActionableCount:
        backfillCoolingCount !== null
          ? Math.max(0, backfillRemaining - backfillCoolingCount)
          : null,
      deepCoolingCount,
      deepParkedCount,
      deepActionableCount:
        deepCoolingCount !== null
          ? Math.max(0, deepRemaining - deepCoolingCount)
          : null,
      sampleCap: POISON_TAIL_STATUS_SAMPLE_LIMIT,
      sampled,
    };
  }

  private async priorFailureCountsByItemId(
    itemIds: readonly string[],
    classifierType: string,
  ): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    if (itemIds.length === 0) return counts;
    if (typeof this.prisma.itemClassification?.groupBy === "function") {
      const rows = (await this.prisma.itemClassification
        .groupBy({
          by: ["itemId"],
          where: {
            itemId: { in: [...itemIds] },
            classifierType,
          },
          _count: { _all: true },
        })
        .catch(() => [])) as Array<{
        itemId: string;
        _count?: { _all?: number };
      }>;
      for (const row of rows) {
        const n = Number(row._count?._all ?? 0);
        if (n > 0) counts.set(row.itemId, n);
      }
      return counts;
    }
    if (typeof this.prisma.itemClassification?.findMany === "function") {
      const rows = (await this.prisma.itemClassification
        .findMany({
          where: {
            itemId: { in: [...itemIds] },
            classifierType,
          },
          select: { itemId: true },
        })
        .catch(() => [])) as Array<{ itemId: string }>;
      for (const row of rows) {
        counts.set(row.itemId, (counts.get(row.itemId) ?? 0) + 1);
      }
    }
    return counts;
  }

  private async recordFailedAttemptMarker(
    itemId: string,
    classifierType: string,
    reason: string,
    now: Date,
    cfg?: FillerConfig,
  ) {
    try {
      const effectiveCfg = cfg ?? this.config();
      let priorFailures = 0;
      if (
        effectiveCfg.poisonTailEnabled &&
        typeof this.prisma.itemClassification?.count === "function"
      ) {
        priorFailures = await this.prisma.itemClassification
          .count({
            where: {
              itemId,
              classifierType,
            },
          })
          .catch(() => 0);
      }
      const plan = computePoisonTailCooldown(
        priorFailures + 1,
        now,
        effectiveCfg,
      );
      await this.prisma.itemClassification.create({
        data: {
          itemId,
          classifierType,
          modelVersion: "filler_attempt_failed_v1",
          result: {
            failedAt: now.toISOString(),
            reason: reason.slice(0, 300),
            failureCount: plan.failureCount,
            cooldownTier: plan.cooldownTier,
            cooldownMs: plan.cooldownMs,
            nextRetryAt: plan.nextRetryAt,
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

  private async peerMarketContextsByItemId(
    items: readonly Pick<
      PublicFillerItemRow,
      | "id"
      | "productId"
      | "titleRaw"
      | "normalizedTitle"
      | "conditionGrade"
      | "categoryIp"
      | "categoryToyType"
      | "priceCurrent"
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

    const peerSelect = {
      id: true,
      productId: true,
      titleRaw: true,
      normalizedTitle: true,
      conditionGrade: true,
      categoryToyType: true,
      priceCurrent: true,
      shippingFee: true,
      priceTotalEst: true,
      status: true,
      listingType: true,
      source: { select: { displayName: true } },
    } as const;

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
          select: peerSelect,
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
          select: peerSelect,
          take: 250,
          orderBy: { detectedAt: "desc" },
        })) as PeerPriceCandidateRow[];
        peersByBucket.set(bucket, peers);
        writeCachedPeers(cacheKey, peers);
      }),
    ]);

    const contexts = new Map<string, PeerMarketContext | null>();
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
      contexts.set(
        item.id,
        selectNarrowPeerMarketContext(
          { ...item, categoryToyType: effectiveToyType },
          combinedPeers,
        ),
      );
    }
    return contexts;
  }

  private async priceHistoryByItemId(
    items: readonly Pick<PublicFillerItemRow, "id" | "priceCurrent">[],
  ): Promise<Map<string, ItemPriceHistorySummary | null>> {
    const out = new Map<string, ItemPriceHistorySummary | null>();
    if (
      items.length === 0 ||
      typeof this.prisma.itemPriceHistory?.findMany !== "function"
    ) {
      return out;
    }
    const itemIds = items.map((item) => item.id);
    const rows = (await this.prisma.itemPriceHistory
      .findMany({
        where: { itemId: { in: itemIds } },
        select: {
          itemId: true,
          priceCurrent: true,
          shippingFee: true,
          bidCount: true,
          observedAt: true,
        },
        orderBy: { observedAt: "desc" },
        take: Math.min(1_000, itemIds.length * 6),
      })
      .catch(() => [])) as ItemPriceHistoryPointRow[];
    const grouped = new Map<string, ItemPriceHistoryPointRow[]>();
    for (const row of rows) {
      const list = grouped.get(row.itemId) ?? [];
      list.push(row);
      grouped.set(row.itemId, list);
    }
    for (const item of items) {
      const historyRows = grouped.get(item.id);
      if (historyRows && historyRows.length > 0) {
        out.set(
          item.id,
          summarizeItemPriceHistory(historyRows, item.priceCurrent),
        );
      }
    }
    return out;
  }

  private buildEnrichmentPromptPayloads(
    items: readonly PublicFillerItemRow[],
    peerContexts: ReadonlyMap<string, PeerMarketContext | null>,
    priceHistories: ReadonlyMap<string, ItemPriceHistorySummary | null>,
    cfg: FillerConfig,
    now: Date,
    priorFailureCounts?: ReadonlyMap<string, number>,
  ): EnrichmentPromptPayloadEntry[] {
    const extractionCfg = productExtractionConfigFromEnv();
    const nowMs = now.getTime();
    return items.map((item) => {
      const priorFailureCount = priorFailureCounts?.get(item.id) ?? 0;
      const poisonRetry =
        cfg.poisonRetryLoadShedEnabled && priorFailureCount > 0;
      const effectiveDescMaxChars = poisonRetry
        ? Math.min(cfg.descMaxChars, cfg.poisonRetryDescMaxChars)
        : cfg.descMaxChars;
      const useRichContext = cfg.richInputContextEnabled && !poisonRetry;
      const rawDescLen = item.descriptionRaw?.length ?? 0;
      const prunedDescription = item.descriptionRaw
        ? pruneDetailTextForBatch(item.descriptionRaw, effectiveDescMaxChars)
        : null;
      const structured = extractionCfg.enabled
        ? extractStructuredProductFacts({
            id: item.id,
            titleRaw: item.titleRaw,
            descriptionRaw: item.descriptionRaw,
            conditionRaw: item.conditionRaw,
            shippingFee: item.shippingFee,
            imageCount: item.imageCount ?? undefined,
            sourceKey: item.source.key,
          })
        : null;
      const redactedDesc = redactPublicListingText(prunedDescription?.text);
      const redactedCondition = redactPublicListingText(
        item.conditionRaw?.slice(
          0,
          poisonRetry ? 120 : cfg.batchBoostActive ? 220 : 180,
        ),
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

      const peerCtx = peerContexts.get(item.id) ?? null;
      const peer = peerCtx?.summary ?? null;
      const compactPeer = peer
        ? {
            count: peer.count,
            minJpy: peer.minJpy,
            p25Jpy: peer.p25Jpy,
            medianJpy: peer.medianJpy,
            p75Jpy: peer.p75Jpy,
            maxJpy: peer.maxJpy,
            ...(useRichContext ? { avgJpy: peer.avgJpy } : {}),
            ...(peer.bucketScope ? { bucketScope: peer.bucketScope } : {}),
          }
        : null;

      const evidenceSnippets =
        useRichContext && structured
          ? [
              ...structured.version.evidence,
              ...structured.lot.evidence,
              ...structured.mainBody.evidence,
              ...structured.accessories.evidence,
              ...structured.condition.evidence,
              ...structured.functionality.evidence,
              ...structured.shipping.evidence,
            ]
              .map((snippet) =>
                redactPublicListingText(snippet)?.slice(
                  0,
                  cfg.batchBoostActive ? 110 : 90,
                ),
              )
              .filter((snippet): snippet is string => Boolean(snippet))
              .slice(0, cfg.batchBoostActive ? 10 : 8)
          : [];

      const compactFacts = structured
        ? {
            ...(structured.version.productLine !== "unknown"
              ? { versionLine: structured.version.productLine }
              : {}),
            ...(structured.version.releaseEdition !== "unknown"
              ? { releaseEdition: structured.version.releaseEdition }
              : {}),
            ...(useRichContext &&
            structured.version.releaseChannel !== "unknown"
              ? { releaseChannel: structured.version.releaseChannel }
              : {}),
            ...(structured.lot.saleStructure !== "unknown"
              ? { saleStructure: structured.lot.saleStructure }
              : {}),
            ...(useRichContext &&
            structured.lot.quantityExact != null
              ? { quantityExact: structured.lot.quantityExact }
              : {}),
            ...(useRichContext &&
            structured.lot.noSplitSale === true
              ? { noSplitSale: true }
              : {}),
            ...(structured.mainBody.status !== "unknown"
              ? { mainBodyStatus: structured.mainBody.status }
              : {}),
            ...(useRichContext &&
            structured.accessories.status !== "unknown"
              ? { accessoriesStatus: structured.accessories.status }
              : {}),
            ...(useRichContext &&
            structured.accessories.missingItems.length > 0
              ? {
                  missingAccessories: structured.accessories.missingItems.slice(
                    0,
                    5,
                  ),
                }
              : {}),
            ...(useRichContext &&
            structured.accessories.includedNotes.length > 0
              ? {
                  includedAccessories:
                    structured.accessories.includedNotes.slice(0, 5),
                }
              : {}),
            ...(useRichContext && structured.condition.boxDamageOnly
              ? { boxDamageOnly: true }
              : {}),
            ...(useRichContext &&
            structured.condition.defects.length > 0
              ? { defects: structured.condition.defects.slice(0, 5) }
              : {}),
            ...(structured.functionality.status !== "unknown"
              ? { functionalityStatus: structured.functionality.status }
              : {}),
            ...(useRichContext &&
            structured.shipping.payer !== "unknown"
              ? { shippingPayer: structured.shipping.payer }
              : {}),
            ...(useRichContext &&
            structured.pickup.constraint !== "unknown"
              ? { pickupConstraint: structured.pickup.constraint }
              : {}),
            ...(useRichContext &&
            structured.excludeFromCompletePriceComps
              ? { excludeFromCompletePriceComps: true }
              : {}),
            ...(evidenceSnippets.length > 0 ? { evidenceSnippets } : {}),
            riskFlags: structured.riskFlags,
          }
        : null;

      // R12: Strictly public attribute + catalog context (zero private/user/ledger data)
      let attributeContext: Record<string, unknown> | null = null;
      if (useRichContext) {
        const attrs: Record<string, unknown> = {};
        if (item.shfLine) attrs.shfLine = item.shfLine;
        if (item.shfReleaseChannel && item.shfReleaseChannel !== "unknown") {
          attrs.shfReleaseChannel = item.shfReleaseChannel;
        }
        if (item.shfEdition && item.shfEdition !== "unknown") {
          attrs.shfEdition = item.shfEdition;
        }
        if (item.shfRegion && item.shfRegion !== "unknown") {
          attrs.shfRegion = item.shfRegion;
        }
        if (item.collectibleSeries) {
          attrs.collectibleSeries = item.collectibleSeries;
        }
        if (typeof item.bidCount === "number" && item.bidCount >= 0) {
          attrs.bidCount = item.bidCount;
        }
        if (item.auctionEndAt) {
          const endMs =
            item.auctionEndAt instanceof Date
              ? item.auctionEndAt.getTime()
              : Date.parse(String(item.auctionEndAt));
          if (Number.isFinite(endMs) && endMs > nowMs) {
            attrs.auctionHoursLeft = Number(
              ((endMs - nowMs) / 3_600_000).toFixed(1),
            );
          }
        }
        if (typeof item.imageCount === "number" && item.imageCount > 0) {
          attrs.imageCount = item.imageCount;
        }
        if (item.status && item.status !== "unknown") {
          attrs.status = item.status;
        }
        const listedAnchor = item.listedAt ?? item.detectedAt;
        if (listedAnchor) {
          const anchorMs =
            listedAnchor instanceof Date
              ? listedAnchor.getTime()
              : Date.parse(String(listedAnchor));
          if (Number.isFinite(anchorMs) && nowMs >= anchorMs) {
            attrs.listingAgeDays = Math.floor((nowMs - anchorMs) / 86_400_000);
          }
        }
        if (item.product) {
          const catalogProduct: Record<string, unknown> = {};
          if (item.product.canonicalName) {
            catalogProduct.canonicalName = redactPublicListingText(
              item.product.canonicalName,
            );
          }
          if (item.product.titleZh) catalogProduct.titleZh = item.product.titleZh;
          if (item.product.productLine) {
            catalogProduct.productLine = item.product.productLine;
          }
          if (item.product.modelNumber) {
            catalogProduct.modelNumber = item.product.modelNumber;
          }
          if (item.product.releaseYear) {
            catalogProduct.releaseYear = item.product.releaseYear;
          }
          if (Object.keys(catalogProduct).length > 0) {
            attrs.catalogProduct = catalogProduct;
          }
        }
        if (Object.keys(attrs).length > 0) {
          attributeContext = attrs;
        }
      }

      const peerMarketContext =
        useRichContext && peerCtx
          ? {
              activePeerCount: peerCtx.activePeerCount,
              soldPeerCount: peerCtx.soldPeerCount,
              ...(peerCtx.discountVsMedianPct != null
                ? { discountVsMedianPct: peerCtx.discountVsMedianPct }
                : {}),
              priceBandPosition: peerCtx.priceBandPosition,
              ...(peerCtx.comparablePeers.length > 0
                ? { comparablePeers: peerCtx.comparablePeers }
                : {}),
            }
          : null;

      const priceHistoryContext = useRichContext
        ? (priceHistories.get(item.id) ?? null)
        : null;

      const payload: Record<string, unknown> = {
        itemId: item.id,
        titleRaw: redactPublicListingText(item.titleRaw) ?? "",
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
        ...(peerMarketContext ? { peerMarketContext } : {}),
        ...(priceHistoryContext ? { priceHistoryContext } : {}),
        ...(attributeContext ? { attributeContext } : {}),
      };
      const sanitizedPayload = sanitizePublicPayloadPii(payload).value;
      const serializedChars = JSON.stringify(sanitizedPayload).length;
      return {
        item,
        rawDescLen,
        prunedDescLen: redactedDesc?.length ?? 0,
        prunedDescription,
        structured,
        payload: sanitizedPayload,
        serializedChars,
        priorFailureCount,
        poisonRetry,
      };
    });
  }

  private async fetchEnrichmentCandidates(
    mode: "backfill" | "deep_analysis",
    cfg: FillerConfig,
    takeLimit: number,
    now: Date,
    extraExcludeIds: readonly string[] = [],
  ): Promise<{
    rows: PublicFillerItemRow[];
    peerContexts: Map<string, PeerMarketContext | null>;
    priceHistories: Map<string, ItemPriceHistorySummary | null>;
    priorFailureCounts: Map<string, number>;
  }> {
    const failureClassifierType = FILLER_FAILURE_CLASSIFIER_TYPES[mode];
    const cooldownCutoff = new Date(now.getTime() - cfg.failureCooldownMs);
    const cooldownExclusion = fillerFailureCooldownExclusionWhere(
      failureClassifierType,
      now,
      cfg,
    );
    const activeIds = [
      ...new Set([...this.inFlightItemIdsByKind[mode], ...extraExcludeIds]),
    ];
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
            ...cooldownExclusion,
          }
        : {
            ...publicFillerItemWhere(),
            ...excludeInFlight,
            classifications: {
              none: { classifierType: FILLER_CLASSIFIER_TYPES.deep_analysis },
            },
            ...cooldownExclusion,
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
      shfLine: true,
      shfReleaseChannel: true,
      shfEdition: true,
      shfRegion: true,
      collectibleSeries: true,
      bidCount: true,
      auctionEndAt: true,
      imageCount: true,
      listedAt: true,
      detectedAt: true,
      status: true,
      product: {
        select: {
          canonicalName: true,
          titleZh: true,
          productLine: true,
          modelNumber: true,
          releaseYear: true,
        },
      },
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
          ...cooldownExclusion,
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

    // R56: deep backlog cleared -> idle quota rechecks stale analyses.
    // Only when no never-analyzed item exists and the env switch is on;
    // oldest listings first. New classification rows append, so the
    // done/remaining accounting (some) is unchanged.
    if (
      mode === "deep_analysis" &&
      primaryItems.length === 0 &&
      cfg.deepRecheckEnabled
    ) {
      const recheckCutoff = new Date(now.getTime() - cfg.deepRecheckMinAgeMs);
      const recheckItems = (await this.prisma.item.findMany({
        where: {
          ...publicFillerItemWhere(),
          ...excludeInFlight,
          ...deepRecheckClassificationWhere(
            recheckCutoff,
            failureClassifierType,
            cooldownCutoff,
            { now, cfg },
          ),
        },
        select: itemSelect,
        orderBy: [{ detectedAt: "asc" }, { id: "asc" }],
        take: takeLimit,
      })) as PublicFillerItemRow[];
      if (recheckItems.length > 0) {
        items = recheckItems;
      }
    }

    if (items.length === 0) {
      return {
        rows: [],
        peerContexts: new Map(),
        priceHistories: new Map(),
        priorFailureCounts: new Map(),
      };
    }
    const [peerContexts, priceHistories, priorFailureCounts] =
      await Promise.all([
        this.peerMarketContextsByItemId(
          items,
          cfg.peerStatsCacheTtlMs,
          now.getTime(),
        ),
        cfg.richInputContextEnabled
          ? this.priceHistoryByItemId(items)
          : Promise.resolve(new Map<string, ItemPriceHistorySummary | null>()),
        cfg.poisonRetryLoadShedEnabled
          ? this.priorFailureCountsByItemId(
              items.map((row) => row.id),
              failureClassifierType,
            )
          : Promise.resolve(new Map<string, number>()),
      ]);
    return { rows: items, peerContexts, priceHistories, priorFailureCounts };
  }

  private enrichmentFetchLimit(
    mode: "backfill" | "deep_analysis",
    cfg: FillerConfig,
    batchSize: number,
    maxBatches: number,
  ): number {
    const takeLimit = batchSize * maxBatches;
    const modeShortCap =
      mode === "deep_analysis" ? cfg.deepShortBatchMax : cfg.shortBatchMax;
    return cfg.sizeBucketingEnabled && maxBatches >= 2
      ? Math.min(
          200,
          Math.max(
            takeLimit,
            Math.ceil(Math.max(batchSize, modeShortCap) * maxBatches * 1.25),
          ),
        )
      : takeLimit;
  }

  private consumePrefetchedEnrichment(
    mode: "backfill" | "deep_analysis",
    cfg: FillerConfig,
    nowMs: number,
  ): PrefetchedEnrichmentSnapshot | null {
    if (!cfg.prefetchEnabled) return null;
    const queue = this.prefetchedEnrichmentQueues[mode];
    const prefetchedSet = this.prefetchedItemIdsByKind[mode];
    const inFlight = this.inFlightItemIdsByKind[mode];
    while (queue.length > 0) {
      const cached = queue.shift()!;
      for (const id of cached.reservedIds) prefetchedSet.delete(id);
      if (nowMs - cached.fetchedAtMs > cfg.prefetchTtlMs) continue;
      const freshPayloads = cached.promptPayloads.filter(
        (entry) => !inFlight.has(entry.item.id),
      );
      if (freshPayloads.length === 0) continue;
      return {
        ...cached,
        rows: freshPayloads.map((entry) => entry.item),
        promptPayloads: freshPayloads,
      };
    }
    return null;
  }

  private triggerEnrichmentPrefetch(
    nextMode: "backfill" | "deep_analysis",
    cfg: FillerConfig,
    maxBatches: number,
    now: Date,
    currentNow: () => Date = () => new Date(),
    chainDepth = 0,
  ): void {
    if (!cfg.prefetchEnabled || !cfg.switches[nextMode]) return;
    const queue = this.prefetchedEnrichmentQueues[nextMode];
    // Prune expired queued snapshots before checking queue depth
    const nowMs = currentNow().getTime();
    while (
      queue.length > 0 &&
      nowMs - queue[0]!.fetchedAtMs > cfg.prefetchTtlMs
    ) {
      const expired = queue.shift()!;
      for (const id of expired.reservedIds) {
        this.prefetchedItemIdsByKind[nextMode].delete(id);
      }
    }
    if (
      queue.length >= cfg.prefetchQueueDepth ||
      this.prefetchInFlight.has(nextMode)
    ) {
      return;
    }
    const configuredBatchSize =
      nextMode === "backfill"
        ? cfg.backfillBatchSize
        : cfg.deepAnalysisBatchSize;
    const batchSize = this.effectiveBatchSizeFor(
      nextMode,
      configuredBatchSize,
      nowMs,
    );
    const fetchLimit = this.enrichmentFetchLimit(
      nextMode,
      cfg,
      batchSize,
      maxBatches,
    );
    const extraExcludeIds = [...this.prefetchedItemIdsByKind[nextMode]];
    this.prefetchInFlight.add(nextMode);
    let shouldChainRefill = false;
    void this.fetchEnrichmentCandidates(
      nextMode,
      cfg,
      fetchLimit,
      now,
      extraExcludeIds,
    )
      .then((fetched) => {
        if (fetched.rows.length > 0) {
          const completedAt = currentNow();
          const promptPayloads = this.buildEnrichmentPromptPayloads(
            fetched.rows,
            fetched.peerContexts,
            fetched.priceHistories,
            cfg,
            completedAt,
            fetched.priorFailureCounts,
          );
          const reservedIds = fetched.rows.map((row) => row.id);
          for (const id of reservedIds) {
            this.prefetchedItemIdsByKind[nextMode].add(id);
          }
          queue.push({
            fetchedAtMs: completedAt.getTime(),
            rows: fetched.rows,
            peerContexts: fetched.peerContexts,
            priceHistories: fetched.priceHistories,
            priorFailureCounts: fetched.priorFailureCounts,
            promptPayloads,
            reservedIds,
            descMaxChars: cfg.descMaxChars,
            batchBoostActive: Boolean(cfg.batchBoostActive),
            poisonRetryLoadShedEnabled: cfg.poisonRetryLoadShedEnabled,
            poisonRetryDescMaxChars: cfg.poisonRetryDescMaxChars,
          });
          if (this.startupPrefetchTriggered && this.startupPrefetchReadyAtMs === 0) {
            this.startupPrefetchReadyAtMs = completedAt.getTime();
          }
          // R14: Chain-refill up to prefetchQueueDepth so concurrent cycles &
          // multi-kind pipelines stay warm instead of stalling at depth 1.
          if (
            cfg.prefetchAdvanceEnabled &&
            queue.length < cfg.prefetchQueueDepth &&
            chainDepth + 1 < cfg.prefetchQueueDepth &&
            fetched.rows.length >= Math.max(1, batchSize)
          ) {
            shouldChainRefill = true;
          }
        }
      })
      .catch(() => undefined)
      .finally(() => {
        this.prefetchInFlight.delete(nextMode);
        if (shouldChainRefill) {
          this.triggerEnrichmentPrefetch(
            nextMode,
            cfg,
            maxBatches,
            now,
            currentNow,
            chainDepth + 1,
          );
        }
      });
  }

  private async fetchDuplicateCandidates(
    cfg: FillerConfig,
    maxBatches: number,
    now: Date,
    extraExcludeIds: readonly string[] = [],
  ): Promise<DuplicateCandidateItem[]> {
    const cooldownExclusion = fillerFailureCooldownExclusionWhere(
      FILLER_FAILURE_CLASSIFIER_TYPES.duplicate_detection,
      now,
      cfg,
    );
    const activeIds = [
      ...new Set([
        ...this.inFlightItemIdsByKind.duplicate_detection,
        ...extraExcludeIds,
      ]),
    ];
    return (await this.prisma.item.findMany({
      where: {
        ...publicFillerItemWhere(),
        ...(activeIds.length > 0 ? { id: { notIn: activeIds } } : {}),
        classifications: {
          none: { classifierType: FILLER_CLASSIFIER_TYPES.duplicate_detection },
        },
        ...cooldownExclusion,
      },
      select: {
        id: true,
        titleRaw: true,
        titleZh: true,
        normalizedTitle: true,
        descriptionRaw: true,
        conditionRaw: true,
        priceCurrent: true,
        shippingFee: true,
        priceTotalEst: true,
        listingType: true,
        imageCount: true,
        manufacturer: true,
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
  }

  private consumePrefetchedDuplicate(
    cfg: FillerConfig,
    nowMs: number,
  ): DuplicateCandidateItem[] | null {
    if (!cfg.prefetchEnabled) return null;
    const queue = this.prefetchedDuplicateQueue;
    const prefetchedSet = this.prefetchedItemIdsByKind.duplicate_detection;
    const inFlight = this.inFlightItemIdsByKind.duplicate_detection;
    while (queue.length > 0) {
      const cached = queue.shift()!;
      for (const id of cached.reservedIds) prefetchedSet.delete(id);
      if (nowMs - cached.fetchedAtMs > cfg.prefetchTtlMs) continue;
      const fresh = cached.candidates.filter((c) => !inFlight.has(c.id));
      if (fresh.length === 0) continue;
      return fresh;
    }
    return null;
  }

  private triggerDuplicatePrefetch(
    cfg: FillerConfig,
    maxBatches: number,
    now: Date,
    currentNow: () => Date = () => new Date(),
    chainDepth = 0,
  ): void {
    if (!cfg.prefetchEnabled || !cfg.switches.duplicate_detection) return;
    const queue = this.prefetchedDuplicateQueue;
    const nowMs = currentNow().getTime();
    while (
      queue.length > 0 &&
      nowMs - queue[0]!.fetchedAtMs > cfg.prefetchTtlMs
    ) {
      const expired = queue.shift()!;
      for (const id of expired.reservedIds) {
        this.prefetchedItemIdsByKind.duplicate_detection.delete(id);
      }
    }
    if (
      queue.length >= cfg.prefetchQueueDepth ||
      this.prefetchInFlight.has("duplicate_detection")
    ) {
      return;
    }
    const extraExcludeIds = [
      ...this.prefetchedItemIdsByKind.duplicate_detection,
    ];
    this.prefetchInFlight.add("duplicate_detection");
    let shouldChainRefill = false;
    void this.fetchDuplicateCandidates(cfg, maxBatches, now, extraExcludeIds)
      .then((candidates) => {
        if (candidates.length > 0) {
          const completedAt = currentNow();
          const reservedIds = candidates.map((c) => c.id);
          for (const id of reservedIds) {
            this.prefetchedItemIdsByKind.duplicate_detection.add(id);
          }
          queue.push({
            fetchedAtMs: completedAt.getTime(),
            candidates,
            reservedIds,
          });
          if (this.startupPrefetchTriggered && this.startupPrefetchReadyAtMs === 0) {
            this.startupPrefetchReadyAtMs = completedAt.getTime();
          }
          if (
            cfg.prefetchAdvanceEnabled &&
            queue.length < cfg.prefetchQueueDepth &&
            chainDepth + 1 < cfg.prefetchQueueDepth &&
            candidates.length >= Math.max(10, cfg.duplicateGroupBatchSize * 2)
          ) {
            shouldChainRefill = true;
          }
        }
      })
      .catch(() => undefined)
      .finally(() => {
        this.prefetchInFlight.delete("duplicate_detection");
        if (shouldChainRefill) {
          this.triggerDuplicatePrefetch(
            cfg,
            maxBatches,
            now,
            currentNow,
            chainDepth + 1,
          );
        }
      });
  }

  /**
   * R12: Rotation-aware background prefetch overlapping LLM execution.
   * Refills the active kind (for sibling concurrent cycles & next wave) AND
   * pre-warms upcoming rotation-ring kinds (backfill / deep_analysis / duplicate)
   * so next dispatch starts with ~0ms candidate-fetch wait.
   */
  private triggerSmartPrefetches(
    currentKind: "backfill" | "deep_analysis" | "duplicate_detection",
    cfg: FillerConfig,
    maxBatches: number,
    now: Date,
    currentNow: () => Date,
  ): void {
    if (!cfg.prefetchEnabled) return;
    const targets = new Set<
      "backfill" | "deep_analysis" | "duplicate_detection"
    >([currentKind]);
    for (const nextKind of this.peekNextAutoKinds(cfg, 2)) {
      if (
        nextKind === "backfill" ||
        nextKind === "deep_analysis" ||
        nextKind === "duplicate_detection"
      ) {
        targets.add(nextKind);
      }
    }
    if (currentKind === "backfill") targets.add("deep_analysis");
    else if (currentKind === "deep_analysis") targets.add("backfill");

    for (const target of targets) {
      if (target === "duplicate_detection") {
        this.triggerDuplicatePrefetch(cfg, maxBatches, now, currentNow);
      } else {
        this.triggerEnrichmentPrefetch(target, cfg, maxBatches, now, currentNow);
      }
    }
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
    const fetchLimit = this.enrichmentFetchLimit(
      mode,
      cfg,
      batchSize,
      maxBatches,
    );
    const failureClassifierType = FILLER_FAILURE_CLASSIFIER_TYPES[mode];

    const fetchStartedAt = Date.now();
    const prefetched = this.consumePrefetchedEnrichment(
      mode,
      cfg,
      currentNow().getTime(),
    );
    let prefetchHit = false;
    let items: PublicFillerItemRow[];
    let preassembledPayloads: EnrichmentPromptPayloadEntry[] | null = null;
    let peerContexts: Map<string, PeerMarketContext | null>;
    let priceHistories: Map<string, ItemPriceHistorySummary | null>;
    let priorFailureCounts: Map<string, number>;
    if (prefetched) {
      prefetchHit = true;
      peerContexts = prefetched.peerContexts;
      priceHistories = prefetched.priceHistories;
      priorFailureCounts = prefetched.priorFailureCounts;
      const slicedRows = prefetched.rows.slice(0, fetchLimit);
      if (
        prefetched.descMaxChars !== cfg.descMaxChars ||
        prefetched.batchBoostActive !== Boolean(cfg.batchBoostActive) ||
        prefetched.poisonRetryLoadShedEnabled !==
          cfg.poisonRetryLoadShedEnabled ||
        prefetched.poisonRetryDescMaxChars !== cfg.poisonRetryDescMaxChars
      ) {
        items = slicedRows;
        preassembledPayloads = this.buildEnrichmentPromptPayloads(
          slicedRows,
          peerContexts,
          priceHistories,
          cfg,
          now,
          priorFailureCounts,
        );
      } else {
        preassembledPayloads = prefetched.promptPayloads.slice(0, fetchLimit);
        items = preassembledPayloads.map((entry) => entry.item);
      }
    } else {
      const fetched = await this.fetchEnrichmentCandidates(
        mode,
        cfg,
        fetchLimit,
        now,
      );
      items = fetched.rows;
      peerContexts = fetched.peerContexts;
      priceHistories = fetched.priceHistories;
      priorFailureCounts = fetched.priorFailureCounts;
    }
    const candidateFetchMs = Date.now() - fetchStartedAt;
    if (!prefetchHit && candidateFetchMs > 0) {
      this.gateway.globalAdmission?.recordIdleHint?.(
        "prefetch_miss_or_db_fetch",
        fetchStartedAt,
        fetchStartedAt + candidateFetchMs,
      );
    }
    if (prefetchHit && cfg.prefetchAdvanceEnabled) {
      this.triggerEnrichmentPrefetch(mode, cfg, maxBatches, now, currentNow);
    }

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
    if (preassembledPayloads) {
      preassembledPayloads = preassembledPayloads.filter((entry) =>
        reservedSet.has(entry.item.id),
      );
    }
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
      isPrefetchableFetch: true,
    });

    try {
      const batcherCfg = unifiedBatcherConfigFromEnv();
      const promptPayloads =
        preassembledPayloads ??
        this.buildEnrichmentPromptPayloads(
          items,
          peerContexts,
          priceHistories,
          cfg,
          now,
          priorFailureCounts,
        );

      // R57: Isolate previously-failed items into dedicated leaf-first small
      // batches (default maxItems=1) with shorter descriptions so poison items
      // never contaminate healthy batches or burn tokens through split trees.
      const cleanPayloads = cfg.poisonRetryLoadShedEnabled
        ? promptPayloads.filter((entry) => !entry.poisonRetry)
        : promptPayloads;
      const retryPayloads = cfg.poisonRetryLoadShedEnabled
        ? promptPayloads.filter((entry) => entry.poisonRetry)
        : [];

      const unifiedPlan =
        cleanPayloads.length > 0
          ? planUnifiedBatches(
              cleanPayloads.map((entry) => ({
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
            )
          : { batches: [] };

      type PlannedFillerBatch = {
        groupKey: string;
        deadlineBucket: "immediate" | "fresh_micro" | "backlog";
        language: "ja" | "zh" | "en" | "mixed";
        lengthTier: EnrichmentSizeBucket;
        riskTier: "high" | "normal";
        targetCap: number;
        baseCap: number;
        entries: EnrichmentPromptPayloadEntry[];
        isPoisonRetry?: boolean;
      };

      const rawBatches: PlannedFillerBatch[] = [];
      if (cleanPayloads.length > 0) {
      if (batcherCfg.enabled && !batcherCfg.shadowMode) {
        if (cfg.sizeBucketingEnabled) {
          // R10/R11/R12: Bucket items by true raw/pruned size x riskTier with
          // output-token-budget-derived caps calibrated separately for backfill
          // (short<=14, medium<=12, long<=8) vs deep_analysis (short<=12, medium<=10, long<=6).
          const bucketed = new Map<
            string,
            {
              sizeBucket: EnrichmentSizeBucket;
              riskTier: "high" | "normal";
              entries: EnrichmentPromptPayloadEntry[];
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
              mode,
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
              mode,
              sizeBucket: group.sizeBucket,
              riskTier: group.riskTier,
              effectiveBatchSize: batchSize,
              configuredBatchSize,
              adaptiveBucketCap,
              cfg,
            });
            const weightPerItem = cfg.outputBudgetSizingEnabled
              ? estimateEnrichmentOutputWeight(
                  group.sizeBucket,
                  group.riskTier,
                  cfg.outputRichness,
                  mode,
                  Boolean(cfg.batchBoostActive),
                )
              : Math.ceil(
                  (cfg.outputRichness === "compact"
                    ? group.sizeBucket === "short"
                      ? 520
                      : group.sizeBucket === "medium"
                        ? 760
                        : group.sizeBucket === "long"
                          ? 1_150
                          : 1_550
                    : group.sizeBucket === "short"
                      ? 600
                      : group.sizeBucket === "medium"
                        ? 860
                        : group.sizeBucket === "long"
                          ? 1_450
                          : 2_400) *
                    (group.riskTier === "high"
                      ? cfg.outputRichness === "compact"
                        ? 1.25
                        : 1.35
                      : 1),
                );
            const maxWeight = cfg.outputBudgetSizingEnabled
              ? Math.min(
                  cfg.batchOutputWeightBudget,
                  deriveEnrichmentBucketCapFromOutputBudget({
                    mode,
                    sizeBucket: group.sizeBucket,
                    riskTier: group.riskTier,
                    outputTokenBudget: cfg.outputTokenBudget,
                    richness: cfg.outputRichness,
                    boostMode: Boolean(cfg.batchBoostActive),
                  }).usableOutputBudget,
                )
              : cfg.batchOutputWeightBudget;
            const sizeStaggerOffsets = cfg.batchStaggerEnabled
              ? buildBatchSizeStaggerPattern(cfg.batchStaggerSizeDelta, maxItems)
              : [];
            const packedBatches = packEntriesByDualBudget(
              group.entries,
              (entry) => ({
                chars: entry.serializedChars,
                weight: weightPerItem,
              }),
              {
                maxItems,
                maxChars: cfg.batchCharBudget,
                maxWeight,
                sizeStaggerOffsets,
              },
            );
            for (const packed of packedBatches) {
              if (
                sizeStaggerOffsets.length > 0 &&
                packedBatches.length > 1 &&
                packed.length < maxItems &&
                packed.length >= 4
              ) {
                this.recordBatchStaggerEvent("pack_stagger", planNowMs);
              }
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
          const highRiskEntries: EnrichmentPromptPayloadEntry[] = [];
          const normalEntries: EnrichmentPromptPayloadEntry[] = [];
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
          cleanPayloads,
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
      }

      if (retryPayloads.length > 0) {
        const retryBatchMax = Math.max(1, cfg.poisonRetryBatchMax);
        const packedRetries = packBatchesByBudget(
          retryPayloads,
          (entry) => entry.serializedChars,
          { maxItems: retryBatchMax, maxChars: cfg.batchCharBudget },
        );
        for (const entries of packedRetries) {
          rawBatches.push({
            groupKey: "enrichment:poison_retry:mixed:short:high:stock",
            deadlineBucket: "backlog",
            language: "mixed",
            lengthTier: "short",
            riskTier: "high",
            targetCap: retryBatchMax,
            baseCap: retryBatchMax,
            entries,
            isPoisonRetry: true,
          });
        }
      }

      // R11: When bucketing produces more than maxBatches, pick the fullest
      // batches (avoiding 1-4 item tail scraps that depress avgTokReq) and
      // immediately release unpicked items so concurrent cycles claim them.
      // R57: Clean batches always sort ahead of poison-retry batches so fresh
      // items are never starved behind retrying poison items.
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
                const leftRetry = left.isPoisonRetry ? 1 : 0;
                const rightRetry = right.isPoisonRetry ? 1 : 0;
                if (leftRetry !== rightRetry) return leftRetry - rightRetry;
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

      // Dispatch lighter/smaller selected batches first, while preserving
      // staggered batch size alternation within each tier when R16 batch
      // completion stagger is enabled (preventing equal-size lockstep waves).
      const batches = [...selectedBatches].sort((left, right) => {
        const tierDiff =
          tierPriority[left.lengthTier] - tierPriority[right.lengthTier];
        if (tierDiff !== 0) return tierDiff;
        if (cfg.batchStaggerEnabled) return 0;
        return left.entries.length - right.entries.length;
      });

      const shouldAdvancePrefetch =
        items.length >= batchSize || batches.length >= 2 || prefetchHit;
      // R12: Trigger rotation-aware + refill-on-consume background prefetch while
      // current batches execute on MegaSeek whenever a full batch (or prefetch
      // refill) is in flight, skipping tiny draining stragglers (<batchSize).
      if (shouldAdvancePrefetch) {
        this.triggerSmartPrefetches(mode, cfg, maxBatches, now, currentNow);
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
        async (batch, batchIdx) => {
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

          // R12: If an earlier concurrent batch in this cycle already truncated
          // and halved this bucket's cap below batch.entries.length, regroup
          // pre-dispatch into <= currentCap chunks so we avoid repeating the split.
          const liveBucketCap =
            !batch.isPoisonRetry && cfg.sizeBucketingEnabled
              ? this.effectiveBucketCapFor(
                  mode,
                  batch.lengthTier,
                  batch.riskTier,
                  currentNow().getTime(),
                )
              : undefined;
          let subBatches: EnrichmentPromptPayloadEntry[][] =
            cfg.truncationHalfBatchDirect &&
            typeof liveBucketCap === "number" &&
            liveBucketCap > 0 &&
            batch.entries.length > liveBucketCap
              ? (() => {
                  const chunks: EnrichmentPromptPayloadEntry[][] = [];
                  for (
                    let offset = 0;
                    offset < batch.entries.length;
                    offset += liveBucketCap
                  ) {
                    chunks.push(
                      batch.entries.slice(offset, offset + liveBucketCap),
                    );
                  }
                  return chunks;
                })()
              : [batch.entries];

          // R13/R14: Proactive pre-dispatch long-tail split — covers BOTH
          // duration target AND (for backfill) predicted output-token target
          // so 12-14 item backfill batches (~10k output tokens, 100-150s)
          // split cleanly to ~6-7 items (~45-60s, higher tok/s/slot) before dispatch.
          // R57: Poison-retry batches are already leaf-first (<= poisonRetryBatchMax),
          // so skip long-tail pre-splitting on them.
          let batchPreSplits = 0;
          const useBackfillTailGov =
            mode === "backfill" && cfg.backfillTailGovernorEnabled;
          const effectivePreSplitEnabled =
            !batch.isPoisonRetry &&
            (cfg.longTailGovernorEnabled || useBackfillTailGov);
          if (effectivePreSplitEnabled) {
            const govNowMs = currentNow().getTime();
            const observedMsPerItem = this.observedUpstreamMsPerItemFor(
              mode,
              govNowMs,
              batch.lengthTier,
            );
            const observedOutPerItem = this.observedOutputTokensPerItemFor(
              mode,
              govNowMs,
              batch.lengthTier,
            );
            const governedSubBatches: EnrichmentPromptPayloadEntry[][] = [];
            for (const candidateChunk of subBatches) {
              const totalInputChars = candidateChunk.reduce(
                (sum, entry) => sum + entry.serializedChars,
                0,
              );
              const estOutputTokens = estimateBatchOutputBudget({
                task: "enrichment",
                mode,
                itemCount: candidateChunk.length,
                totalInputChars,
                riskTier: batch.riskTier,
                sizeBucket: batch.lengthTier,
              });
              const predictedOutputTokens = estimateBatchExpectedOutputTokens({
                kind: mode,
                sizeBucket: batch.lengthTier,
                riskTier: batch.riskTier,
                itemCount: candidateChunk.length,
                estimatedOutputTokens: estOutputTokens,
                observedOutputTokensPerItem: observedOutPerItem,
                backfillTailCalibrated: useBackfillTailGov,
              });
              const estDurationMs = estimateBatchLlmDurationMs({
                kind: mode,
                sizeBucket: batch.lengthTier,
                riskTier: batch.riskTier,
                itemCount: candidateChunk.length,
                totalInputChars,
                estimatedOutputTokens: estOutputTokens,
                observedUpstreamMsPerItem: observedMsPerItem,
                observedOutputTokensPerItem: observedOutPerItem,
                backfillTailCalibrated: useBackfillTailGov,
              });
              const baseTargetMs = useBackfillTailGov
                ? Math.min(
                    cfg.longTailPreSplitTargetMs,
                    cfg.backfillPreSplitTargetMs,
                  )
                : cfg.longTailPreSplitTargetMs;
              const effectiveTargetMs = cfg.batchStaggerEnabled
                ? computeStaggeredTargetMs(
                    baseTargetMs,
                    batchIdx,
                    cfg.batchStaggerTargetJitterMs,
                    {
                      minMs: 35_000,
                      maxMs: Math.max(
                        baseTargetMs,
                        cfg.longTailSlowThresholdMs - 10_000,
                      ),
                    },
                  )
                : baseTargetMs;
              const plannedChunks = planProactiveLongTailChunks(candidateChunk, {
                enabled: effectivePreSplitEnabled,
                estimatedDurationMs: estDurationMs,
                targetMs: effectiveTargetMs,
                predictedOutputTokens,
                outputTokenTarget: useBackfillTailGov
                  ? cfg.backfillPredictedOutputTokenTarget
                  : undefined,
                minChunkSize:
                  batch.lengthTier === "long" ||
                  batch.lengthTier === "ultra_long"
                    ? 3
                    : 4,
                maxChunks: 3,
                staggerChunks: cfg.batchStaggerEnabled,
              });
              if (plannedChunks.preSplit) {
                batchPreSplits += 1;
                if (plannedChunks.staggered) {
                  this.recordBatchStaggerEvent("asymmetric_presplit", govNowMs);
                }
              }
              governedSubBatches.push(...plannedChunks.chunks);
            }
            subBatches = governedSubBatches;
          }

          let topLevelBatchClean = true;
          let topLevelBatchProcessed = 0;
          let topLevelBatchLastDoneMs = currentNow().getTime();
          let subBatchIndex = 0;

          const resolveLiveDispatchCap = () => {
            if (!cfg.dispatchGateEnabled) return batchConcurrency;
            const live = this.liveAdmissionState(
              quotaState,
              currentNow().getTime(),
              batchConcurrency,
            );
            return Math.max(
              1,
              Math.min(
                batchConcurrency,
                live.liveEffectiveBg - live.externalActive,
              ),
            );
          };
          const dispatchSlotOptions = cfg.dispatchGateEnabled
            ? {
                maxQueueDepth: cfg.dispatchQueueBuffer,
                maxWaitMs: cfg.dispatchMaxEstQueueWaitMs,
              }
            : undefined;

          for (const subBatchEntries of subBatches) {
            const recordPreSplitsForThisChunk =
              subBatchIndex === 0 ? batchPreSplits : 0;
            subBatchIndex += 1;
            if (!batchShouldContinue()) {
              interrupted = true;
              return;
            }
            const dispatchQueuedAtMs = Date.now();
            let activeReleaseDispatch = await this.acquireFillerDispatchSlot(
              resolveLiveDispatchCap,
              batchShouldContinue,
              dispatchSlotOptions,
            );
            if (
              !activeReleaseDispatch &&
              cfg.dispatchGateEnabled &&
              cfg.deferAlignEnabled &&
              batchShouldContinue()
            ) {
              const alignWaitStart = Date.now();
              await this.waitForSlotRelease(cfg.deferAlignWaitMs);
              if (batchShouldContinue()) {
                activeReleaseDispatch = await this.acquireFillerDispatchSlot(
                  resolveLiveDispatchCap,
                  batchShouldContinue,
                  dispatchSlotOptions,
                );
              }
              this.recordDeferAlignEvent(
                Date.now(),
                Boolean(activeReleaseDispatch),
                Date.now() - alignWaitStart,
              );
            }
            if (!activeReleaseDispatch) {
              if (cfg.dispatchGateEnabled) {
                this.recordDispatchGateDeferred(
                  "slot_queue_full",
                  currentNow().getTime(),
                );
              }
              if (dispatchedTopLevelBatches === 0) {
                interrupted = true;
              }
              return;
            }
            const dispatchAcquiredAtMs = Date.now();
            let dispatchWaitMs = Math.max(
              0,
              dispatchAcquiredAtMs - dispatchQueuedAtMs,
            );
            // True idle gap: when dispatch didn't have to wait on saturated slots,
            // measure time since last slot release; when queued for a full slot,
            // idle gap is 0 and wait is accounted separately in dispatchWaitMs!
            const batchGapMs =
              dispatchWaitMs > 0
                ? 0
                : this.lastBatchSlotReleasedAtMs > 0 &&
                    dispatchAcquiredAtMs >= this.lastBatchSlotReleasedAtMs
                  ? dispatchAcquiredAtMs - this.lastBatchSlotReleasedAtMs
                  : null;
            dispatchedTopLevelBatches += 1;
            const startedAt = dispatchAcquiredAtMs;
            let llmMsSum = 0;
            let upstreamMsSum = 0;
            let admissionWaitMsSum = 0;
            let persistMsSum = 0;
            let queueDeadlineTimeoutCount = 0;
            let totalTokensSum = 0;
            let inputTokensSum = 0;
            let outputTokensSum = 0;
            let tokenSampleReqs = 0;
            const droppedInBatch = new Map<string, string>();
            let outcome:
              | Awaited<
                  ReturnType<
                    typeof executeSplittableBatch<
                      EnrichmentPromptPayloadEntry,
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
                  subBatchEntries,
                  async (slice) => {
                    const pendingSlice = slice.filter(
                      (entry) => !persistedIds.has(entry.item.id),
                    );
                    if (pendingSlice.length === 0) return [];
                    if (!activeReleaseDispatch) {
                      const reQueueStart = Date.now();
                      activeReleaseDispatch =
                        await this.acquireFillerDispatchSlot(
                          resolveLiveDispatchCap,
                          batchShouldContinue,
                          dispatchSlotOptions,
                        );
                      if (!activeReleaseDispatch) {
                        interrupted = true;
                        return [];
                      }
                      dispatchWaitMs += Math.max(0, Date.now() - reQueueStart);
                    }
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
                      mode,
                      itemCount: pendingSlice.length,
                      totalInputChars: userContent.length,
                      riskTier: batch.riskTier,
                      sizeBucket: batch.lengthTier,
                    });
                    const execNowMs = currentNow().getTime();
                    const estimatedExecutionMs = estimateBatchLlmDurationMs({
                      kind: mode,
                      sizeBucket: batch.lengthTier,
                      riskTier: batch.riskTier,
                      itemCount: pendingSlice.length,
                      totalInputChars: userContent.length,
                      estimatedOutputTokens: outputBudget,
                      observedUpstreamMsPerItem: this.observedUpstreamMsPerItemFor(
                        mode,
                        execNowMs,
                        batch.lengthTier,
                      ),
                      observedOutputTokensPerItem:
                        this.observedOutputTokensPerItemFor(
                          mode,
                          execNowMs,
                          batch.lengthTier,
                        ),
                      backfillTailCalibrated: useBackfillTailGov,
                    });
                    const executionBudgetMs = cfg.longTailGovernorEnabled
                      ? Math.max(
                          batchTimeoutMs,
                          Math.min(
                            cfg.timeoutHeavyMs,
                            Math.ceil(estimatedExecutionMs * 1.35),
                          ),
                        )
                      : batchTimeoutMs;
                    const llmStart = Date.now();
                    let execution: Awaited<
                      ReturnType<ProductAiService["execute"]>
                    >;
                    try {
                      execution = await this.productAi.execute<{
                        items?: unknown;
                      }>(operation, {
                        responseSchema: batchItemEnrichmentSchema(expectedIds),
                        dataClass: "public_market",
                        costPolicy: "free_only",
                        priority: "background",
                        maxTokens: outputBudget,
                        timeoutMs: executionBudgetMs,
                        executionBudgetMs,
                        estimatedExecutionMs,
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
                    } catch (execErr) {
                      const execDetail = extractGatewayErrorDetails(execErr);
                      if (
                        classifySplitCause(execDetail) === "gateway_deadline" &&
                        /\[QUEUE_WAIT_DEADLINE\]/i.test(execDetail.reason)
                      ) {
                        queueDeadlineTimeoutCount += 1;
                      }
                      throw execErr;
                    } finally {
                      // R14: Release dispatch slot IMMEDIATELY when MegaSeek HTTP
                      // completes (BEFORE serial DB persist), so the buffered next
                      // batch fires into the freed slot with ~0ms handoff gap!
                      const releaseNow = activeReleaseDispatch;
                      activeReleaseDispatch = null;
                      releaseNow?.();
                    }
                    llmMsSum += Date.now() - llmStart;
                    if (execution.timing) {
                      admissionWaitMsSum += execution.timing.admissionWaitMs;
                      upstreamMsSum += execution.timing.upstreamMs;
                    }
                    if (execution.usage && execution.usage.totalTokens > 0) {
                      totalTokensSum += execution.usage.totalTokens;
                      inputTokensSum += execution.usage.inputTokens;
                      outputTokensSum += execution.usage.outputTokens;
                      tokenSampleReqs += 1;
                    }
                    if (
                      shouldAdvancePrefetch &&
                      cfg.prefetchEnabled &&
                      cfg.prefetchAdvanceEnabled
                    ) {
                      this.triggerSmartPrefetches(
                        mode,
                        cfg,
                        maxBatches,
                        now,
                        currentNow,
                      );
                    }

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
                        droppedInBatch.set(
                          item.id,
                          "missing_or_dropped_by_salvage",
                        );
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
                    const persistElapsed = Date.now() - persistStart;
                    persistMsSum += persistElapsed;
                    if (persistElapsed > 0) {
                      this.gateway.globalAdmission?.recordIdleHint?.(
                        "persist_handoff",
                        persistStart,
                        persistStart + persistElapsed,
                      );
                    }
                    return persisted;
                  },
                  {
                    minBatchSize: 1,
                    allowPartialResults: true,
                    smallBatchFirst: true,
                    shouldContinue: batchShouldContinue,
                    shouldRetrySameSliceOnce: cfg.emptyRetryOnceEnabled
                      ? (_slice, retryErr) => {
                          const detail = extractGatewayErrorDetails(retryErr);
                          const cause = classifySplitCause(detail);
                          return (
                            cause === "empty" ||
                            (cause === "gateway_deadline" &&
                              /\[QUEUE_WAIT_DEADLINE\]/i.test(detail.reason))
                          );
                        }
                      : undefined,
                    sameSliceRetryDelayMs: cfg.emptyRetryDelayMs,
                    onSameSliceRetry: (slice, retryErr) => {
                      const detail = extractGatewayErrorDetails(retryErr);
                      this.logger.warn(
                        `Retrying ${mode} ${batch.lengthTier}:${batch.riskTier} batch of ${slice.length} items once after transient ${detail.code}: ${sanitizeFillerErrorReason(detail.reason)}`,
                      );
                    },
                    truncationHalfBatchDirect: cfg.truncationHalfBatchDirect,
                    isTruncationError: (err) =>
                      classifySplitCause(extractGatewayErrorDetails(err)) ===
                      "truncation",
                    onSplit: (slice, splitError) => {
                      const detail = extractGatewayErrorDetails(splitError);
                      const splitNow = currentNow();
                      const splitCause = classifySplitCause(detail);
                      batchSplitCauses.push(splitCause);
                      // Actual upstream model TIMEOUT or output truncation shrinks
                      // adaptive batch size (never queue-wait GATEWAY_DEADLINE or
                      // pure transient empty false positives), and at most once per
                      // batch so recursive splits never cascade-collapse batch size.
                      // R57: Poison-retry batches never shrink healthy adaptive caps.
                      const shrinkCause = classifyAdaptiveShrinkCause(detail);
                      if (
                        !batch.isPoisonRetry &&
                        !batchRecordedAdaptiveTimeout &&
                        shrinkCause
                      ) {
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
              activeReleaseDispatch?.();
              activeReleaseDispatch = null;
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
                  cfg,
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
            topLevelBatchProcessed += batchProcessed;
            topLevelBatchLastDoneMs = doneNow.getTime();
            if (batchSplits > 0 || batchFailedCount > 0 || batchHardInterrupted) {
              topLevelBatchClean = false;
            }
            const effectiveUpstreamMs =
              upstreamMsSum > 0 ? upstreamMsSum : llmMsSum || Date.now() - startedAt;
            let slowBatchTrims = 0;
            if (
              !batch.isPoisonRetry &&
              cfg.sizeBucketingEnabled &&
              batchSplits === 0 &&
              batchFailedCount === 0 &&
              batchProcessed > 0
            ) {
              const trimmed = this.recordSlowBucketBatch(
                mode,
                batch.lengthTier,
                batch.riskTier,
                subBatchEntries.length,
                batch.baseCap,
                effectiveUpstreamMs,
                cfg,
                doneNow.getTime(),
              );
              if (trimmed) slowBatchTrims = 1;
            }
            this.recordTimingEvent({
              atMs: doneNow.getTime(),
              kind: mode,
              llmBatchMs: llmMsSum || Date.now() - startedAt,
              upstreamLlmMs: upstreamMsSum,
              dispatchWaitMs,
              admissionWaitMs: admissionWaitMsSum,
              persistMs: persistMsSum,
              batchGapMs,
              splits: batchSplits,
              preSplits: recordPreSplitsForThisChunk,
              slowBatchTrims,
              requests: batchRequests,
              sameSliceRetries: outcome?.sameSliceRetries ?? 0,
              truncationRegroups: outcome?.truncationRegroups ?? 0,
              queueDeadlineTimeouts: queueDeadlineTimeoutCount,
              totalTokens: totalTokensSum,
              inputTokens: inputTokensSum,
              outputTokens: outputTokensSum,
              tokenSampleRequests: tokenSampleReqs,
              sizeBucket: batch.lengthTier,
              riskTier: batch.riskTier,
              batchItems: subBatchEntries.length,
              splitCauses: batchSplitCauses,
              isBatchCompletion: true,
            });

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
              plannedItems: subBatchEntries.length,
              sentItems: subBatchEntries.length,
              passedItems: batchProcessed,
              failedItems: batchFailedCount,
              retriedBadItems: outcome?.sameSliceRetries ?? 0,
              cacheHits: 0,
              truncatedItems: subBatchEntries.filter(
                (entry) => entry.prunedDescription?.truncated,
              ).length,
              durationMs: Date.now() - startedAt,
            });
            if (outcome?.interrupted || batchHardInterrupted) {
              interrupted = true;
            }
          }

          if (
            !batch.isPoisonRetry &&
            topLevelBatchClean &&
            topLevelBatchProcessed > 0
          ) {
            if (cfg.sizeBucketingEnabled) {
              this.recordCleanBucketSuccess(
                mode,
                batch.lengthTier,
                batch.riskTier,
                batch.baseCap,
                topLevelBatchLastDoneMs,
              );
            }
            this.recordCleanBatchSuccess(
              mode,
              configuredBatchSize,
              cfg,
              topLevelBatchLastDoneMs,
            );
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
    const prefetched = this.consumePrefetchedDuplicate(
      cfg,
      currentNow().getTime(),
    );
    let prefetchHit = false;
    let candidates: DuplicateCandidateItem[];
    if (prefetched) {
      prefetchHit = true;
      candidates = prefetched;
    } else {
      candidates = await this.fetchDuplicateCandidates(cfg, maxBatches, now);
    }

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
      if (!prefetchHit && candidateFetchMs > 0) {
        this.gateway.globalAdmission?.recordIdleHint?.(
          "prefetch_miss_or_db_fetch",
          fetchStartedAt,
          fetchStartedAt + candidateFetchMs,
        );
      }
      if (prefetchHit && cfg.prefetchAdvanceEnabled) {
        this.triggerDuplicatePrefetch(cfg, maxBatches, now, currentNow);
      }
      this.recordTimingEvent({
        atMs: currentNow().getTime(),
        kind: "duplicate_detection",
        candidateFetchMs,
        prefetchHit,
        isPrefetchableFetch: true,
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
          details: {
            singletonsMarked,
            groupsEvaluated: 0,
            candidateFetchMs,
            prefetchHit,
          },
        };
      }

      const configuredDupBatchSize = cfg.duplicateGroupBatchSize;
      const effectiveDupBatchSize = this.effectiveBatchSizeFor(
        "duplicate_detection",
        configuredDupBatchSize,
        now.getTime(),
      );
      const dupSnippetCap = cfg.richInputContextEnabled
        ? cfg.batchBoostActive
          ? DEFAULT_FILLER_CONC_CAP_DUP_SNIPPET_MAX_CHARS
          : 480
        : 180;
      const extractionCfgForDup = cfg.richInputContextEnabled
        ? productExtractionConfigFromEnv()
        : null;
      const dupPriorFailureCounts = cfg.poisonRetryLoadShedEnabled
        ? await this.priorFailureCountsByItemId(
            selectedGroups.flatMap((g) => g.items.map((item) => item.id)),
            FILLER_FAILURE_CLASSIFIER_TYPES.duplicate_detection,
          )
        : new Map<string, number>();
      const poisonRetryGroupIds = new Set<string>();
      const cleanSelectedGroups: DuplicateCandidateGroup[] = [];
      const retrySelectedGroups: DuplicateCandidateGroup[] = [];
      for (const group of selectedGroups) {
        const hasPriorFailure =
          cfg.poisonRetryLoadShedEnabled &&
          group.items.some((item) => (dupPriorFailureCounts.get(item.id) ?? 0) > 0);
        if (hasPriorFailure) {
          poisonRetryGroupIds.add(group.groupId);
          retrySelectedGroups.push(group);
        } else {
          cleanSelectedGroups.push(group);
        }
      }
      // R10/R11/R12: Bound duplicate batches by BOTH group count AND total member items
      // (default 64 items/batch, rollbackable to 48) so 16 small groups or 8-10 large
      // clusters pack efficiently without exploding into 120-item mega-requests.
      const dupStaggerOffsets = cfg.batchStaggerEnabled
        ? buildBatchSizeStaggerPattern(
            cfg.batchStaggerSizeDelta,
            effectiveDupBatchSize,
          )
        : [];
      const packedCleanGroupBatches =
        cleanSelectedGroups.length > 0
          ? packEntriesByDualBudget(
              cleanSelectedGroups,
              (group) => ({
                chars: group.items.reduce(
                  (sum, item) =>
                    sum +
                    item.titleRaw.length +
                    Math.min(dupSnippetCap, item.descriptionRaw?.length ?? 0),
                  160,
                ),
                weight: group.items.length,
              }),
              {
                maxItems: effectiveDupBatchSize,
                maxChars: cfg.batchCharBudget,
                maxWeight: cfg.dupMaxItemsPerBatch,
                sizeStaggerOffsets: dupStaggerOffsets,
              },
            )
          : [];
      // R57: Isolate previously-failed duplicate groups into leaf-first batches
      const packedRetryGroupBatches =
        retrySelectedGroups.length > 0
          ? packBatchesByBudget(
              retrySelectedGroups,
              (group) =>
                group.items.reduce(
                  (sum, item) =>
                    sum +
                    item.titleRaw.length +
                    Math.min(
                      Math.min(dupSnippetCap, cfg.poisonRetryDescMaxChars),
                      item.descriptionRaw?.length ?? 0,
                    ),
                  160,
                ),
              {
                maxItems: Math.max(1, cfg.poisonRetryBatchMax),
                maxChars: cfg.batchCharBudget,
              },
            )
          : [];
      const packedGroupBatches = [
        ...packedCleanGroupBatches,
        ...packedRetryGroupBatches,
      ];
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
      const groupBatches = cfg.batchStaggerEnabled
        ? [...selectedGroupBatches]
        : [...selectedGroupBatches].sort(
            (left, right) => left.length - right.length,
          );

      const shouldAdvanceDupPrefetch =
        filteredCandidates.length >= effectiveDupBatchSize ||
        groupBatches.length >= 2 ||
        prefetchHit;
      // R12: Trigger rotation-aware background prefetch while duplicate LLM batches execute
      if (shouldAdvanceDupPrefetch) {
        this.triggerSmartPrefetches(
          "duplicate_detection",
          cfg,
          maxBatches,
          now,
          currentNow,
        );
      }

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

      const resolveLiveDupDispatchCap = () => {
        if (!cfg.dispatchGateEnabled) return batchConcurrency;
        const live = this.liveAdmissionState(
          quotaState,
          currentNow().getTime(),
          batchConcurrency,
        );
        return Math.max(
          1,
          Math.min(
            batchConcurrency,
            live.liveEffectiveBg - live.externalActive,
          ),
        );
      };
      const dupDispatchSlotOptions = cfg.dispatchGateEnabled
        ? {
            maxQueueDepth: cfg.dispatchQueueBuffer,
            maxWaitMs: cfg.dispatchMaxEstQueueWaitMs,
          }
        : undefined;

      await runWithConcurrency(
        groupBatches,
        batchConcurrency,
        async (batch, batchIdx) => {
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
          let batchRecordedAdaptiveTimeout = false;
          const batchTotalMembers = batch.reduce(
            (sum, g) => sum + g.items.length,
            0,
          );
          const batchEstInputChars = batch.reduce(
            (sum, g) =>
              sum +
              g.items.reduce(
                (itemSum, item) =>
                  itemSum +
                  item.titleRaw.length +
                  Math.min(dupSnippetCap, item.descriptionRaw?.length ?? 0),
                220,
              ),
            0,
          );
          const batchEstOutputTokens = estimateBatchOutputBudget({
            task: "duplicate",
            itemCount: batch.length,
            memberCount: batchTotalMembers,
            totalInputChars: Math.max(1, batchEstInputChars),
          });
          const batchEstDurationMs = estimateBatchLlmDurationMs({
            kind: "duplicate_detection",
            itemCount: batch.length,
            memberCount: batchTotalMembers,
            totalInputChars: Math.max(1, batchEstInputChars),
            estimatedOutputTokens: batchEstOutputTokens,
            observedUpstreamMsPerItem: this.observedUpstreamMsPerItemFor(
              "duplicate_detection",
              currentNow().getTime(),
            ),
          });
          const dupTargetMs = cfg.batchStaggerEnabled
            ? computeStaggeredTargetMs(
                cfg.longTailPreSplitTargetMs,
                batchIdx,
                cfg.batchStaggerTargetJitterMs,
                {
                  minMs: 45_000,
                  maxMs: Math.max(
                    cfg.longTailPreSplitTargetMs,
                    cfg.longTailSlowThresholdMs - 10_000,
                  ),
                },
              )
            : cfg.longTailPreSplitTargetMs;
          const plannedDupChunks = planProactiveLongTailChunks(batch, {
            enabled: cfg.longTailGovernorEnabled,
            estimatedDurationMs: batchEstDurationMs,
            targetMs: dupTargetMs,
            minChunkSize: 4,
            maxChunks: 3,
            staggerChunks: cfg.batchStaggerEnabled,
          });
          if (plannedDupChunks.preSplit && plannedDupChunks.staggered) {
            this.recordBatchStaggerEvent(
              "asymmetric_presplit",
              currentNow().getTime(),
            );
          }
          const dupSubBatches = plannedDupChunks.chunks;
          const dupPreSplits = plannedDupChunks.preSplit ? 1 : 0;
          let dupSubIdx = 0;

          for (const subBatch of dupSubBatches) {
            if (!dupShouldContinue()) {
              interrupted = true;
              break;
            }
            const dispatchQueuedAtMs = Date.now();
            let activeReleaseDispatch = await this.acquireFillerDispatchSlot(
              resolveLiveDupDispatchCap,
              dupShouldContinue,
              dupDispatchSlotOptions,
            );
            if (
              !activeReleaseDispatch &&
              cfg.dispatchGateEnabled &&
              cfg.deferAlignEnabled &&
              dupShouldContinue()
            ) {
              const alignWaitStart = Date.now();
              await this.waitForSlotRelease(cfg.deferAlignWaitMs);
              if (dupShouldContinue()) {
                activeReleaseDispatch = await this.acquireFillerDispatchSlot(
                  resolveLiveDupDispatchCap,
                  dupShouldContinue,
                  dupDispatchSlotOptions,
                );
              }
              this.recordDeferAlignEvent(
                Date.now(),
                Boolean(activeReleaseDispatch),
                Date.now() - alignWaitStart,
              );
            }
            if (!activeReleaseDispatch) {
              if (cfg.dispatchGateEnabled) {
                this.recordDispatchGateDeferred(
                  "slot_queue_full",
                  currentNow().getTime(),
                );
              }
              if (dispatchedTopLevelBatches === 0) {
                interrupted = true;
              }
              break;
            }
            const dispatchAcquiredAtMs = Date.now();
            let subDispatchWaitMs = Math.max(
              0,
              dispatchAcquiredAtMs - dispatchQueuedAtMs,
            );
            const subBatchGapMs =
              subDispatchWaitMs > 0
                ? 0
                : this.lastBatchSlotReleasedAtMs > 0 &&
                    dispatchAcquiredAtMs >= this.lastBatchSlotReleasedAtMs
                  ? dispatchAcquiredAtMs - this.lastBatchSlotReleasedAtMs
                  : null;
            dispatchedTopLevelBatches += 1;
            const recordDupPreSplits = dupSubIdx === 0 ? dupPreSplits : 0;
            dupSubIdx += 1;
            const subBatchMembers = subBatch.reduce(
              (sum, g) => sum + g.items.length,
              0,
            );
            const subStartedAt = dispatchAcquiredAtMs;
            let subLlmMsSum = 0;
            let subUpstreamMsSum = 0;
            let subAdmissionWaitMsSum = 0;
            let subPersistMsSum = 0;
            let subQueueDeadlineTimeouts = 0;
            let subTotalTokensSum = 0;
            let subInputTokensSum = 0;
            let subOutputTokensSum = 0;
            let subTokenSampleReqs = 0;
            let subProcessedItems = 0;
            let subFailedGroups = 0;
            let subErrorRequests = 0;
            let subHardInterrupted = false;
            const subSplitCauses: FillerSplitCause[] = [];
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
                  subBatch,
                  async (slice) => {
                    const pendingGroups = slice.filter(
                      (group) => !persistedGroupIds.has(group.groupId),
                    );
                    if (pendingGroups.length === 0) return [];
                    if (!activeReleaseDispatch) {
                      const reQueueStart = Date.now();
                      activeReleaseDispatch =
                        await this.acquireFillerDispatchSlot(
                          resolveLiveDupDispatchCap,
                          dupShouldContinue,
                          dupDispatchSlotOptions,
                        );
                      if (!activeReleaseDispatch) {
                        interrupted = true;
                        return [];
                      }
                      subDispatchWaitMs += Math.max(
                        0,
                        Date.now() - reQueueStart,
                      );
                    }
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
                  const dupUserContent = JSON.stringify(sanitizePublicPayloadPii({
                    groups: pendingGroups.map((group) => ({
                      groupId: group.groupId,
                      titleSimilarity: group.maxSimilarity,
                      items: group.items.map((item) => {
                        const effectiveDupSnippetCap = poisonRetryGroupIds.has(
                          group.groupId,
                        )
                          ? Math.min(dupSnippetCap, cfg.poisonRetryDescMaxChars)
                          : dupSnippetCap;
                        const snippet = redactPublicListingText(
                          item.descriptionRaw?.slice(0, effectiveDupSnippetCap),
                        );
                        const condSnippet = cfg.richInputContextEnabled
                          ? redactPublicListingText(
                              item.conditionRaw?.slice(0, 140),
                            )
                          : null;
                        const dupStructured =
                          cfg.richInputContextEnabled &&
                          extractionCfgForDup?.enabled
                            ? extractStructuredProductFacts({
                                id: item.id,
                                titleRaw: item.titleRaw,
                                descriptionRaw: item.descriptionRaw,
                                conditionRaw: item.conditionRaw,
                                shippingFee: item.shippingFee,
                                imageCount: item.imageCount ?? undefined,
                                sourceKey: item.source.key,
                              })
                            : null;
                        const dupFacts = dupStructured
                          ? {
                              ...(dupStructured.version.productLine !== "unknown"
                                ? { versionLine: dupStructured.version.productLine }
                                : {}),
                              ...(dupStructured.version.releaseEdition !== "unknown"
                                ? {
                                    releaseEdition:
                                      dupStructured.version.releaseEdition,
                                  }
                                : {}),
                              ...(dupStructured.lot.saleStructure !== "unknown"
                                ? { saleStructure: dupStructured.lot.saleStructure }
                                : {}),
                              ...(dupStructured.lot.quantityExact != null
                                ? { quantityExact: dupStructured.lot.quantityExact }
                                : {}),
                              ...(dupStructured.mainBody.status !== "unknown"
                                ? { mainBodyStatus: dupStructured.mainBody.status }
                                : {}),
                              ...(dupStructured.riskFlags.length > 0
                                ? { riskFlags: dupStructured.riskFlags }
                                : {}),
                            }
                          : null;
                        return {
                          id: item.id,
                          titleRaw:
                            redactPublicListingText(item.titleRaw) ?? "",
                          ...(item.titleZh
                            ? {
                                titleZh:
                                  redactPublicListingText(item.titleZh) ?? "",
                              }
                            : {}),
                          ...(cfg.richInputContextEnabled &&
                          item.normalizedTitle
                            ? {
                                normalizedTitle:
                                  redactPublicListingText(
                                    item.normalizedTitle,
                                  ) ?? "",
                              }
                            : {}),
                          priceCurrentJpy: item.priceCurrent,
                          ...(item.shippingFee != null
                            ? { shippingFeeJpy: item.shippingFee }
                            : {}),
                          ...(cfg.richInputContextEnabled &&
                          item.priceTotalEst != null
                            ? { priceTotalEstJpy: item.priceTotalEst }
                            : {}),
                          ...(cfg.richInputContextEnabled &&
                          item.listingType &&
                          item.listingType !== "unknown"
                            ? { listingType: item.listingType }
                            : {}),
                          ...(cfg.richInputContextEnabled &&
                          item.manufacturer &&
                          item.manufacturer !== Manufacturer.unknown
                            ? { manufacturer: item.manufacturer }
                            : {}),
                          ...(cfg.richInputContextEnabled &&
                          typeof item.imageCount === "number" &&
                          item.imageCount > 0
                            ? { imageCount: item.imageCount }
                            : {}),
                          conditionGrade: item.conditionGrade,
                          ...(condSnippet ? { conditionRaw: condSnippet } : {}),
                          platform: item.source.displayName,
                          ...(snippet ? { descriptionSnippet: snippet } : {}),
                          ...(dupFacts && Object.keys(dupFacts).length > 0
                            ? { deterministicFacts: dupFacts }
                            : {}),
                        };
                      }),
                    })),
                  }).value);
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
                  const dupEstExecMs = estimateBatchLlmDurationMs({
                    kind: "duplicate_detection",
                    itemCount: pendingGroups.length,
                    memberCount: pendingMemberCount,
                    totalInputChars: dupUserContent.length,
                    estimatedOutputTokens: dupOutputBudget,
                    observedUpstreamMsPerItem: this.observedUpstreamMsPerItemFor(
                      "duplicate_detection",
                      currentNow().getTime(),
                    ),
                  });
                  const dupExecutionBudgetMs = cfg.longTailGovernorEnabled
                    ? Math.max(
                        cfg.timeoutDupMs,
                        Math.min(
                          cfg.timeoutHeavyMs,
                          Math.ceil(dupEstExecMs * 1.35),
                        ),
                      )
                    : cfg.timeoutDupMs;
                  const llmStart = Date.now();
                  let execution: Awaited<
                    ReturnType<AiGatewayService["executeJson"]>
                  >;
                  try {
                    execution = await this.gateway.executeJson<{
                      groups?: unknown;
                    }>({
                      task: "cross_validation",
                      dataClass: "public_market",
                      costPolicy: "free_only",
                      priority: "background",
                      maxTokens: dupOutputBudget,
                      timeoutMs: dupExecutionBudgetMs,
                      executionBudgetMs: dupExecutionBudgetMs,
                      estimatedExecutionMs: dupEstExecMs,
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
                  } catch (dupErr) {
                    const dupDetail = extractGatewayErrorDetails(dupErr);
                    if (
                      classifySplitCause(dupDetail) === "gateway_deadline" &&
                      /\[QUEUE_WAIT_DEADLINE\]/i.test(dupDetail.reason)
                    ) {
                      subQueueDeadlineTimeouts += 1;
                    }
                    throw dupErr;
                  } finally {
                    // R14: Release dispatch slot IMMEDIATELY when MegaSeek HTTP
                    // returns (BEFORE up to 48 serial DB writes), eliminating
                    // zero-idle gaps between batches.
                    const releaseNow = activeReleaseDispatch;
                    activeReleaseDispatch = null;
                    releaseNow?.();
                  }
                  subLlmMsSum += Date.now() - llmStart;
                  if (execution.timing) {
                    subAdmissionWaitMsSum += execution.timing.admissionWaitMs;
                    subUpstreamMsSum += execution.timing.upstreamMs;
                  }
                  if (execution.usage && execution.usage.totalTokens > 0) {
                    subTotalTokensSum += execution.usage.totalTokens;
                    subInputTokensSum += execution.usage.inputTokens;
                    subOutputTokensSum += execution.usage.outputTokens;
                    subTokenSampleReqs += 1;
                  }
                  if (
                    shouldAdvanceDupPrefetch &&
                    cfg.prefetchEnabled &&
                    cfg.prefetchAdvanceEnabled
                  ) {
                    this.triggerSmartPrefetches(
                      "duplicate_detection",
                      cfg,
                      maxBatches,
                      now,
                      currentNow,
                    );
                  }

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
                      subFailedGroups += 1;
                      for (const member of group.items) {
                        await this.recordFailedAttemptMarker(
                          member.id,
                          FILLER_FAILURE_CLASSIFIER_TYPES.duplicate_detection,
                          "missing_or_dropped_by_salvage",
                          now,
                          cfg,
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
                      subProcessedItems += group.items.length;
                      persisted.push(verdict);
                    } catch (persistError) {
                      subFailedGroups += 1;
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
                          cfg,
                        );
                      }
                    }
                  }
                  const dupPersistElapsed = Date.now() - persistStart;
                  subPersistMsSum += dupPersistElapsed;
                  if (dupPersistElapsed > 0) {
                    this.gateway.globalAdmission?.recordIdleHint?.(
                      "persist_handoff",
                      persistStart,
                      persistStart + dupPersistElapsed,
                    );
                  }
                  return persisted;
                },
                {
                  minBatchSize: 1,
                  allowPartialResults: true,
                  smallBatchFirst: true,
                  shouldContinue: dupShouldContinue,
                  shouldRetrySameSliceOnce: cfg.emptyRetryOnceEnabled
                    ? (_slice, retryErr) => {
                        const detail = extractGatewayErrorDetails(retryErr);
                        const cause = classifySplitCause(detail);
                        return (
                          cause === "empty" ||
                          (cause === "gateway_deadline" &&
                            /\[QUEUE_WAIT_DEADLINE\]/i.test(detail.reason))
                        );
                      }
                    : undefined,
                  sameSliceRetryDelayMs: cfg.emptyRetryDelayMs,
                  truncationHalfBatchDirect: cfg.truncationHalfBatchDirect,
                  isTruncationError: (err) =>
                    classifySplitCause(extractGatewayErrorDetails(err)) ===
                    "truncation",
                  onSplit: (slice, splitError) => {
                    const detail = extractGatewayErrorDetails(splitError);
                    const splitNow = currentNow();
                    subSplitCauses.push(classifySplitCause(detail));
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
              subHardInterrupted = true;
              interrupted = true;
              subErrorRequests = 1;
            }
            } finally {
              activeReleaseDispatch?.();
              activeReleaseDispatch = null;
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
                    cfg,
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
              subFailedGroups += outcome.failedItems.length;
            }

            const subSplits = outcome?.splits ?? 0;
            const subRequests = (outcome?.requests ?? 0) + subErrorRequests;
            processedItems += subProcessedItems;
            failed += subFailedGroups;
            splits += subSplits;
            requests += subRequests;

            const doneNow = currentNow();
            const subEffectiveUpstreamMs =
              subUpstreamMsSum > 0
                ? subUpstreamMsSum
                : subLlmMsSum || Date.now() - subStartedAt;
            let dupSlowTrim = 0;
            if (
              cfg.longTailGovernorEnabled &&
              subSplits === 0 &&
              subFailedGroups === 0 &&
              subProcessedItems > 0
            ) {
              if (subEffectiveUpstreamMs >= cfg.longTailSlowThresholdMs) {
                this.duplicateSlowStreak += 1;
                const severeSlow =
                  subEffectiveUpstreamMs >=
                  Math.max(135_000, cfg.longTailSlowThresholdMs + 25_000);
                if (severeSlow || this.duplicateSlowStreak >= 2) {
                  this.duplicateSlowStreak = 0;
                  this.recordBatchTimeoutShrink(
                    "duplicate_detection",
                    subBatch.length,
                    configuredDupBatchSize,
                    cfg,
                    doneNow.getTime(),
                    "truncation",
                  );
                  dupSlowTrim = 1;
                }
              } else {
                this.duplicateSlowStreak = 0;
              }
            }

            this.recordTimingEvent({
              atMs: doneNow.getTime(),
              kind: "duplicate_detection",
              llmBatchMs: subLlmMsSum || Date.now() - subStartedAt,
              upstreamLlmMs: subUpstreamMsSum,
              dispatchWaitMs: subDispatchWaitMs,
              admissionWaitMs: subAdmissionWaitMsSum,
              persistMs: subPersistMsSum,
              batchGapMs: subBatchGapMs,
              splits: subSplits,
              preSplits: recordDupPreSplits,
              slowBatchTrims: dupSlowTrim,
              requests: subRequests,
              sameSliceRetries: outcome?.sameSliceRetries ?? 0,
              truncationRegroups: outcome?.truncationRegroups ?? 0,
              queueDeadlineTimeouts: subQueueDeadlineTimeouts,
              totalTokens: subTotalTokensSum,
              inputTokens: subInputTokensSum,
              outputTokens: subOutputTokensSum,
              tokenSampleRequests: subTokenSampleReqs,
              batchItems: subBatch.length,
              batchMembers: subBatchMembers,
              splitCauses: subSplitCauses,
              isBatchCompletion: true,
            });

            if (
              subSplits === 0 &&
              subFailedGroups === 0 &&
              subProcessedItems > 0
            ) {
              this.recordCleanBatchSuccess(
                "duplicate_detection",
                configuredDupBatchSize,
                cfg,
                doneNow.getTime(),
              );
            }

            if (
              subProcessedItems > 0 ||
              subFailedGroups > 0 ||
              subSplits > 0 ||
              subRequests > 0
            ) {
              this.recordCategoryRunStats(
                "duplicate_detection",
                {
                  processed: subProcessedItems,
                  failed: subFailedGroups,
                  splits: subSplits,
                  requests: subRequests,
                },
                doneNow,
              );
            }
            if (outcome?.interrupted || subHardInterrupted) {
              interrupted = true;
            }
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
          prefetchHit,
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
      const resolveLiveMarketDispatchCap = () => {
        if (!cfg.dispatchGateEnabled) return batchConcurrency;
        const live = this.liveAdmissionState(
          quotaState,
          currentNow().getTime(),
          batchConcurrency,
        );
        return Math.max(
          1,
          Math.min(
            batchConcurrency,
            live.liveEffectiveBg - live.externalActive,
          ),
        );
      };
      const marketDispatchSlotOptions = cfg.dispatchGateEnabled
        ? {
            maxQueueDepth: cfg.dispatchQueueBuffer,
            maxWaitMs: cfg.dispatchMaxEstQueueWaitMs,
          }
        : undefined;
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

          const dispatchQueuedAtMs = Date.now();
          const releaseMarketDispatch = await this.acquireFillerDispatchSlot(
            resolveLiveMarketDispatchCap,
            () => !interrupted && (shouldContinue ? shouldContinue() : true),
            marketDispatchSlotOptions,
          );
          if (!releaseMarketDispatch) {
            interrupted = true;
            return;
          }
          const marketDispatchWaitMs = Math.max(
            0,
            Date.now() - dispatchQueuedAtMs,
          );

          attempts += 1;
          requests += 1;
          let marketReleased = false;
          const releaseOnce = () => {
            if (marketReleased) return;
            marketReleased = true;
            releaseMarketDispatch();
          };
          try {
            const llmStart = Date.now();
            let execution: Awaited<
              ReturnType<AiGatewayService["executeJson"]>
            >;
            try {
              execution = await this.gateway.executeJson<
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
                    content: JSON.stringify(sanitizePublicPayloadPii({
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
                            ) ?? "";
                          const titleRaw =
                            redactPublicListingText(item.titleRaw) ?? "";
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
                    }).value),
                  },
                ],
              });
            } finally {
              releaseOnce();
            }
            const llmMs = Math.max(0, Date.now() - llmStart);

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

            const persistStart = Date.now();
            await this.prisma.aiBrief.upsert(upsertArgs);
            const persistMs = Math.max(0, Date.now() - persistStart);
            this.failedMarketTargetCooldowns.delete(cooldownKey);
            generated += 1;
            const doneNow = currentNow();
            this.recordTimingEvent({
              atMs: doneNow.getTime(),
              kind: "market_content",
              llmBatchMs: llmMs,
              upstreamLlmMs: execution.timing?.upstreamMs ?? 0,
              dispatchWaitMs: marketDispatchWaitMs,
              admissionWaitMs: execution.timing?.admissionWaitMs ?? 0,
              persistMs,
              splits: 0,
              requests: 1,
              totalTokens: execution.usage?.totalTokens ?? 0,
              inputTokens: execution.usage?.inputTokens ?? 0,
              outputTokens: execution.usage?.outputTokens ?? 0,
              tokenSampleRequests:
                execution.usage && execution.usage.totalTokens > 0 ? 1 : 0,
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
