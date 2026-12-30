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
  packBatchesByBudget,
} from "./ai-batch-runner.js";
import {
  MEGASEEK_DAILY_GROUP,
  MEGASEEK_MAX_OUTPUT_TOKENS,
} from "./ai-config.js";
import {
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

export type FillerConfig = {
  enabled: boolean;
  switches: Record<FillerWorkloadKind, boolean>;
  backfillBatchSize: number;
  deepAnalysisBatchSize: number;
  duplicateGroupBatchSize: number;
  marketSegmentsPerCycle: number;
  batchCharBudget: number;
  maxBatchesPerCycle: number;
  failureCooldownMs: number;
  rotationWeights: Record<FillerWorkloadKind, number>;
};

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
      48,
      1,
      80,
    ),
    deepAnalysisBatchSize: envPositiveInt(
      env,
      "AI_FILLER_DEEP_ANALYSIS_BATCH_SIZE",
      52,
      1,
      80,
    ),
    duplicateGroupBatchSize: envPositiveInt(
      env,
      "AI_FILLER_DUPLICATE_GROUP_BATCH_SIZE",
      40,
      1,
      60,
    ),
    marketSegmentsPerCycle: envPositiveInt(
      env,
      "AI_FILLER_MARKET_SEGMENTS_PER_CYCLE",
      6,
      1,
      16,
    ),
    batchCharBudget: envPositiveInt(
      env,
      "AI_FILLER_BATCH_CHAR_BUDGET",
      150_000,
      8_000,
      165_000,
    ),
    maxBatchesPerCycle: envPositiveInt(
      env,
      "AI_FILLER_MAX_BATCHES_PER_CYCLE",
      4,
      1,
      12,
    ),
    failureCooldownMs: envPositiveInt(
      env,
      "AI_FILLER_FAILURE_COOLDOWN_MS",
      DEFAULT_FILLER_FAILURE_COOLDOWN_MS,
      60_000,
      24 * 60 * 60_000,
    ),
    rotationWeights: parseRotationWeightsEnv(env.AI_FILLER_ROTATION_WEIGHTS),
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

function backfillNeedsWorkWhere(): Prisma.ItemWhereInput {
  return {
    ...publicFillerItemWhere(),
    OR: [
      { titleZh: null },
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

type PeerPriceSummary = {
  count: number;
  minJpy: number;
  p25Jpy: number;
  medianJpy: number;
  p75Jpy: number;
  maxJpy: number;
  avgJpy: number;
};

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
  private readonly failedMarketTargetCooldowns = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: AiGatewayService,
    private readonly productAi: ProductAiService,
  ) {}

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

    const [
      publicTotal,
      backfillRemaining,
      deepAnalysisDone,
      duplicateDone,
      priceGuidesToday,
      weeklyReportsThisWeek,
      todayTaskRuns,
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
                period: { startsWith: "price_guide:" },
                periodStart: dayStart,
              },
            })
            .catch(() => 0)
        : Promise.resolve(0),
      canQueryBrief
        ? this.prisma.aiBrief
            .count({
              where: {
                period: { startsWith: "weekly_report:" },
                periodStart: weekStart,
              },
            })
            .catch(() => 0)
        : Promise.resolve(0),
      canGroupRuns
        ? this.prisma.aiRun
            .groupBy({
              by: ["task"],
              where: {
                quotaGroup: MEGASEEK_DAILY_GROUP,
                startedAt: { gte: dayStart },
              },
              _sum: { quotaReservation: true },
              _count: { _all: true },
            })
            .catch(() => [])
        : Promise.resolve([]),
    ]);

    const taskTokenMap = new Map<string, number>();
    for (const row of todayTaskRuns as Array<{
      task: string;
      _sum?: { quotaReservation?: number | null };
    }>) {
      taskTokenMap.set(row.task, Number(row._sum?.quotaReservation ?? 0));
    }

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
    const todayFillerTokens = Object.values(todayTokensByCategory).reduce(
      (sum, value) => sum + value,
      0,
    );

    const runStats = this.buildTodayRunStats(now);

    return {
      enabled: cfg.enabled,
      switches: cfg.switches,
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
      todayFillerTokens,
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
    const status = await this.gateway.resourceStatus();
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

    for (const kind of candidates) {
      if (!cfg.switches[kind]) continue;
      try {
        const result = await this.runWorkload(
          kind,
          cfg,
          quotaState,
          maxBatches,
          options.shouldContinue,
          effectiveNow,
        );
        if (
          result.processed > 0 ||
          result.failed > 0 ||
          result.splits > 0 ||
          result.requests > 0
        ) {
          this.recordCategoryRunStats(kind, result, effectiveNow);
        }
        if (
          result.processed > 0 ||
          result.requests > 0 ||
          result.failed > 0 ||
          requestedKind !== "auto"
        ) {
          if (
            result.processed > 0 ||
            result.requests > 0 ||
            result.failed > 0
          ) {
            this.lastRunAtByKind[kind] = effectiveNow.getTime();
          }
          return {
            ...result,
            kind: requestedKind,
            executedKind: kind,
          };
        }
      } catch (error) {
        const code = extractGatewayErrorCode(error);
        if (code === "AI_BACKGROUND_QUOTA_STOPPED") {
          return {
            kind: requestedKind,
            executedKind: kind,
            skipped: "quota_95_stopped",
            stopped: true,
            quotaState: "stopped",
            quotaResetAt:
              "resetAt" in status ? String(status.resetAt ?? "") : undefined,
            processed: 0,
            failed: 0,
            splits: 0,
            requests: 0,
            interrupted: true,
          };
        }
        throw error;
      }
    }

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
    shouldContinue?: () => boolean,
    now = new Date(),
  ): Promise<FillerRunResult> {
    if (kind === "backfill") {
      return this.runBackfillOrDeepAnalysis(
        "backfill",
        cfg,
        quotaState,
        maxBatches,
        shouldContinue,
        now,
      );
    }
    if (kind === "deep_analysis") {
      return this.runBackfillOrDeepAnalysis(
        "deep_analysis",
        cfg,
        quotaState,
        maxBatches,
        shouldContinue,
        now,
      );
    }
    if (kind === "duplicate_detection") {
      return this.runDuplicateDetection(
        cfg,
        quotaState,
        maxBatches,
        shouldContinue,
        now,
      );
    }
    return this.runMarketContent(cfg, quotaState, shouldContinue, now);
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

  private async peerStatsByBucket(
    items: readonly Pick<PublicFillerItemRow, "categoryIp" | "categoryToyType">[],
  ) {
    const bucketKeys = [
      ...new Set(
        items.map((item) => `${item.categoryIp}:${item.categoryToyType}`),
      ),
    ];
    const stats = new Map<string, PeerPriceSummary | null>();
    await Promise.all(
      bucketKeys.map(async (bucket) => {
        const [categoryIp, categoryToyType] = bucket.split(":") as [
          CategoryIp,
          ToyType,
        ];
        const peers = await this.prisma.item.findMany({
          where: {
            ...publicFillerItemWhere(),
            categoryIp,
            ...(categoryToyType !== ToyType.unknown
              ? { categoryToyType }
              : {}),
          },
          select: { priceCurrent: true },
          take: 200,
          orderBy: { detectedAt: "desc" },
        });
        stats.set(
          bucket,
          summarizePrices(peers.map((peer) => peer.priceCurrent)),
        );
      }),
    );
    return stats;
  }

  private async runBackfillOrDeepAnalysis(
    mode: "backfill" | "deep_analysis",
    cfg: FillerConfig,
    quotaState: GatewayQuotaState,
    maxBatches: number,
    shouldContinue?: () => boolean,
    now = new Date(),
  ): Promise<FillerRunResult> {
    const batchSize =
      mode === "backfill" ? cfg.backfillBatchSize : cfg.deepAnalysisBatchSize;
    const takeLimit = batchSize * maxBatches;
    const failureClassifierType = FILLER_FAILURE_CLASSIFIER_TYPES[mode];
    const cooldownCutoff = new Date(now.getTime() - cfg.failureCooldownMs);
    const where: Prisma.ItemWhereInput =
      mode === "backfill"
        ? {
            ...backfillNeedsWorkWhere(),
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

    const items = (await this.prisma.item.findMany({
      where,
      select: {
        id: true,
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
      },
      orderBy: [{ detectedAt: "desc" }, { id: "asc" }],
      take: takeLimit,
    })) as PublicFillerItemRow[];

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

    const peerStats = await this.peerStatsByBucket(items);
    const extractionCfg = productExtractionConfigFromEnv();
    const batcherCfg = unifiedBatcherConfigFromEnv();
    const promptPayloads = items.map((item) => {
      const prunedDescription = item.descriptionRaw
        ? pruneDetailTextForBatch(item.descriptionRaw, 1_800)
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
      return {
        item,
        prunedDescription,
        structured,
        payload: {
          itemId: item.id,
          titleRaw: item.titleRaw,
          descriptionRaw: prunedDescription?.text ?? null,
          descriptionIncompleteRiskEvidence:
            prunedDescription?.incompleteRiskEvidence ?? false,
          conditionRaw: item.conditionRaw?.slice(0, 300) ?? null,
          priceCurrentJpy: item.priceCurrent,
          shippingFeeJpy: item.shippingFee,
          priceTotalEstJpy: item.priceTotalEst,
          quantityEst: item.quantityEst,
          listingType: item.listingType,
          platform: item.source.displayName,
          currentClassification: {
            categoryIp: item.categoryIp,
            categoryToyType: item.categoryToyType,
            manufacturer: item.manufacturer,
            conditionGrade: item.conditionGrade,
            confidence: item.confidence,
          },
          ...(structured
            ? {
                deterministicFacts: {
                  versionLine: structured.version.productLine,
                  releaseEdition: structured.version.releaseEdition,
                  saleStructure: structured.lot.saleStructure,
                  mainBodyStatus: structured.mainBody.status,
                  functionalityStatus: structured.functionality.status,
                  riskFlags: structured.riskFlags,
                },
              }
            : {}),
          peerPriceStatsJpy:
            peerStats.get(`${item.categoryIp}:${item.categoryToyType}`) ?? null,
        },
      };
    });

    const unifiedPlan = planUnifiedBatches(
      promptPayloads.map((entry) => ({
        id: entry.item.id,
        text: `${entry.item.titleRaw}\n${entry.prunedDescription?.text ?? ""}`,
        payload: entry,
        priorityHint: "background",
        sourceKey: entry.item.source.key,
      })),
      {
        task: "enrichment",
        backlogBatchSizeOverride: batchSize,
        maxBatchChars: cfg.batchCharBudget,
        config: batcherCfg,
      },
    );

    const batches =
      batcherCfg.enabled && !batcherCfg.shadowMode
        ? unifiedPlan.batches.map((planned) => ({
            groupKey: planned.groupKey,
            deadlineBucket: planned.deadlineBucket,
            language: planned.language,
            lengthTier: planned.lengthTier,
            riskTier: planned.riskTier,
            entries: planned.items.map((item) => item.payload),
          }))
        : packBatchesByBudget(
            promptPayloads,
            (entry) => JSON.stringify(entry.payload).length,
            { maxItems: batchSize, maxChars: cfg.batchCharBudget },
          ).map((entries) => ({
            groupKey: "enrichment:legacy:mixed:medium:normal:any",
            deadlineBucket: "backlog" as const,
            language: "mixed" as const,
            lengthTier: "medium" as const,
            riskTier: "normal" as const,
            entries,
          }));

    const recorder = new BatchTelemetryRecorder();
    const persistedIds = new Set<string>();
    let processed = 0;
    let failed = 0;
    let splits = 0;
    let requests = 0;
    let interrupted = false;

    for (const batch of batches) {
      if (shouldContinue && !shouldContinue()) {
        interrupted = true;
        break;
      }
      const startedAt = Date.now();
      const droppedInBatch = new Map<string, string>();
      const outcome = await executeSplittableBatch(
        batch.entries,
        async (slice) => {
          const pendingSlice = slice.filter(
            (entry) => !persistedIds.has(entry.item.id),
          );
          if (pendingSlice.length === 0) return [];
          const expectedIds = pendingSlice.map((entry) => entry.item.id);
          const operation =
            mode === "backfill" ? "automatic_classification" : "procurement_filter";
          const execution = await this.productAi.execute<{
            items?: unknown;
          }>(operation, {
            responseSchema: batchItemEnrichmentSchema(expectedIds),
            dataClass: "public_market",
            costPolicy: "free_only",
            priority: "background",
            maxTokens: MEGASEEK_MAX_OUTPUT_TOKENS,
            messages: [
              {
                role: "system",
                content:
                  '你是日本特摄中古商品批量翻译与深度采购分析引擎。一次请求内对输入的全部公开商品逐条完成：1) 完整中文翻译（titleZh/descriptionZh/conditionZh/shippingZh，保留数字、数量、角色、版本、缺件与瑕疵）；2) 规范化名称 normalizedTitle 与枚举分类（categoryIp/categoryToyType/manufacturer/conditionGrade/quantityEst）；3) 深度分析（sellingPointsZh 核心卖点、jianlouRationaleZh 捡漏评分理由、priceComparisonZh 严格依据输入 peerPriceStatsJpy 的同类比价结论、conditionSummaryZh 成色与风险简评）。严禁编造输入中不存在的价格、数量、运费或配件；peerPriceStatsJpy 为 null 或 count<3 时 priceComparisonZh 必须明确写“同类样本不足”。若 deterministicFacts 提示空箱/本体缺失/任选其一/ジャンク，绝不可写为完整品捡漏。必须覆盖全部 itemId 且顺序一致，只输出严格 JSON：{"items":[{"itemId":"...","titleZh":"...","descriptionZh":"...|null","conditionZh":"...|null","shippingZh":"...|null","normalizedTitle":"...|null","categoryIp":"...","categoryToyType":"...","manufacturer":"...","conditionGrade":"...","quantityEst":整数或null,"sellingPointsZh":"...","jianlouRationaleZh":"...","priceComparisonZh":"...","conditionSummaryZh":"...","confidence":0到1}]}。',
              },
              {
                role: "user",
                content: JSON.stringify({
                  mode,
                  items: pendingSlice.map((entry) => entry.payload),
                }),
              },
            ],
          });

          const rawItems = Array.isArray(execution.data.items)
            ? (execution.data.items as BatchEnrichmentEntry[])
            : [];
          const byId = new Map(
            rawItems.map((entry) => [entry.itemId, entry]),
          );
          const persisted: BatchEnrichmentEntry[] = [];
          for (const { item } of pendingSlice) {
            if (persistedIds.has(item.id)) continue;
            const enriched = byId.get(item.id);
            if (!enriched) {
              droppedInBatch.set(item.id, "missing_or_dropped_by_salvage");
              continue;
            }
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
          }
          return persisted;
        },
        {
          minBatchSize: 1,
          allowPartialResults: true,
          shouldContinue,
          onSplit: (slice) =>
            this.logger.warn(
              `Splitting ${mode} batch of ${slice.length} items after parse/schema error`,
            ),
        },
      );

      for (const failedEntry of outcome.failedItems) {
        const failedItemId = failedEntry.item.item.id;
        if (!persistedIds.has(failedItemId)) {
          droppedInBatch.set(
            failedItemId,
            failedEntry.error instanceof Error
              ? failedEntry.error.message
              : String(failedEntry.error),
          );
        }
      }
      for (const [failedItemId, reason] of droppedInBatch.entries()) {
        if (persistedIds.has(failedItemId)) continue;
        await this.recordFailedAttemptMarker(
          failedItemId,
          failureClassifierType,
          reason,
          now,
        );
      }

      const batchFailedCount = droppedInBatch.size;
      processed += outcome.results.length;
      failed += batchFailedCount;
      splits += outcome.splits;
      requests += outcome.requests;
      recorder.record({
        groupKey: batch.groupKey,
        task: "enrichment",
        deadlineBucket: batch.deadlineBucket,
        language: batch.language,
        lengthTier: batch.lengthTier,
        riskTier: batch.riskTier,
        plannedItems: batch.entries.length,
        sentItems: batch.entries.length,
        passedItems: outcome.results.length,
        failedItems: batchFailedCount,
        retriedBadItems: 0,
        cacheHits: 0,
        truncatedItems: batch.entries.filter(
          (entry) => entry.prunedDescription?.truncated,
        ).length,
        durationMs: Date.now() - startedAt,
      });
      if (outcome.interrupted) {
        interrupted = true;
        break;
      }
    }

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
      },
    };
  }

  private async persistItemEnrichment(
    item: PublicFillerItemRow,
    enriched: BatchEnrichmentEntry,
    modelVersion: string,
    mode: "backfill" | "deep_analysis",
    now: Date,
  ) {
    const canUpgradeClassification =
      enriched.confidence >= 0.75 || item.confidence < 0.7;
    const proposedFields: Record<string, unknown> = {
      titleZh: item.titleZh || enriched.titleZh,
      descriptionZh:
        item.descriptionZh ?? enriched.descriptionZh ?? item.descriptionRaw,
      conditionZh:
        item.conditionZh ?? enriched.conditionZh ?? item.conditionRaw,
      shippingZh: item.shippingZh ?? enriched.shippingZh,
      normalizedTitle: item.normalizedTitle || enriched.normalizedTitle,
      detailsZh: mergeDeepAnalysisDetailsZh(item.detailsZh, enriched),
    };

    if (canUpgradeClassification) {
      if (
        item.categoryIp === CategoryIp.unknown &&
        enriched.categoryIp !== CategoryIp.unknown
      )
        proposedFields.categoryIp = enriched.categoryIp;
      if (
        item.categoryToyType === ToyType.unknown &&
        enriched.categoryToyType !== ToyType.unknown
      )
        proposedFields.categoryToyType = enriched.categoryToyType;
      if (
        item.manufacturer === Manufacturer.unknown &&
        enriched.manufacturer !== Manufacturer.unknown
      )
        proposedFields.manufacturer = enriched.manufacturer;
      if (
        item.conditionGrade === ConditionGrade.unknown &&
        enriched.conditionGrade !== ConditionGrade.unknown
      )
        proposedFields.conditionGrade = enriched.conditionGrade;
      if (item.quantityEst == null && enriched.quantityEst != null)
        proposedFields.quantityEst = enriched.quantityEst;
    }

    const versioningState = readItemVersioningState(item.extractionEvidence);
    const taskKind = mode === "backfill" ? "backfill" : "deep_analysis";
    const inputDigest = computeTaskInputDigest(taskKind, {
      titleRaw: item.titleRaw,
      descriptionRaw: item.descriptionRaw,
      conditionRaw: item.conditionRaw,
      sourceKey: item.source.key,
    });
    const idempotencyKey = buildTaskIdempotencyKey({
      subjectId: item.id,
      task: taskKind,
      inputDigest,
      snapshotVersion: versioningState.snapshotVersion,
      contractVersion: "batch_item_enrichment@1",
    });

    const commit = commitVersionedAiResult(versioningState, {
      task: taskKind,
      attemptId: `${mode}:${item.id}:${now.getTime()}`,
      idempotencyKey,
      inputDigest,
      currentInputDigest: inputDigest,
      expectedSnapshotVersion: versioningState.snapshotVersion,
      contractVersion: "batch_item_enrichment@1",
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
    shouldContinue?: () => boolean,
    now = new Date(),
  ): Promise<FillerRunResult> {
    const cooldownCutoff = new Date(now.getTime() - cfg.failureCooldownMs);
    const candidates = (await this.prisma.item.findMany({
      where: {
        ...publicFillerItemWhere(),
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

    const { groups, singletons } = buildSimilarTitleGroups(candidates);
    const selectedGroups = groups.slice(
      0,
      cfg.duplicateGroupBatchSize * maxBatches,
    );

    if (singletons.length > 0) {
      await Promise.all(
        singletons.map((item) =>
          this.prisma.itemClassification.create({
            data: {
              itemId: item.id,
              classifierType: FILLER_CLASSIFIER_TYPES.duplicate_detection,
              modelVersion: "prefilter_no_similar_v1",
              result: {
                sameProduct: false,
                reason: "no_similar_title_candidate",
              } as Prisma.InputJsonValue,
              confidence: 1,
              conflict: false,
            },
          }),
        ),
      );
    }

    if (selectedGroups.length === 0) {
      return {
        kind: "duplicate_detection",
        quotaState,
        processed: singletons.length,
        failed: 0,
        splits: 0,
        requests: 0,
        interrupted: false,
        details: { singletonsMarked: singletons.length, groupsEvaluated: 0 },
      };
    }

    const groupBatches = packBatchesByBudget(
      selectedGroups,
      (group) =>
        group.items.reduce(
          (sum, item) =>
            sum + item.titleRaw.length + (item.descriptionRaw?.length ?? 0),
          120,
        ),
      {
        maxItems: cfg.duplicateGroupBatchSize,
        maxChars: cfg.batchCharBudget,
      },
    );

    let processedItems = singletons.length;
    let duplicatesFlagged = 0;
    let failed = 0;
    let splits = 0;
    let requests = 0;
    let interrupted = false;

    const persistedGroupIds = new Set<string>();
    for (const batch of groupBatches) {
      if (shouldContinue && !shouldContinue()) {
        interrupted = true;
        break;
      }
      const outcome = await executeSplittableBatch(
        batch,
        async (slice) => {
          const pendingGroups = slice.filter(
            (group) => !persistedGroupIds.has(group.groupId),
          );
          if (pendingGroups.length === 0) return [];
          const expectedGroupIds = pendingGroups.map((group) => group.groupId);
          type DuplicateVerdict = {
            groupId: string;
            sameProduct: boolean;
            confidence: number;
            canonicalTitleZh: string;
            canonicalItemId: string | null;
            duplicateItemIds: string[];
            reasonZh: string;
          };
          const execution = await this.gateway.executeJson<{
            groups?: unknown;
          }>({
            task: "cross_validation",
            dataClass: "public_market",
            costPolicy: "free_only",
            priority: "background",
            maxTokens: MEGASEEK_MAX_OUTPUT_TOKENS,
            responseSchema: batchDuplicateDetectionSchema(expectedGroupIds),
            messages: [
              {
                role: "system",
                content:
                  '你是日本特摄中古商品同款归并审核员。输入是若干组标题相似的公开在售商品。逐组判断组内商品是否属于同一款具体商品（版本/系列/型号/单品vs打包一致），给出规范中文名 canonicalTitleZh、代表商品 canonicalItemId 与应归并的 duplicateItemIds（仅限输入中的 id，不含 canonicalItemId），以及中文判断理由 reasonZh。若仅是同IP不同型号/不同打包数量，sameProduct 必须为 false。只输出严格 JSON：{"groups":[{"groupId":"...","sameProduct":true或false,"confidence":0到1,"canonicalTitleZh":"...","canonicalItemId":"...|null","duplicateItemIds":["..."],"reasonZh":"..."}]}。',
              },
              {
                role: "user",
                content: JSON.stringify({
                  groups: pendingGroups.map((group) => ({
                    groupId: group.groupId,
                    titleSimilarity: group.maxSimilarity,
                    items: group.items.map((item) => ({
                      id: item.id,
                      titleRaw: item.titleRaw,
                      titleZh: item.titleZh,
                      priceCurrentJpy: item.priceCurrent,
                      shippingFeeJpy: item.shippingFee,
                      conditionGrade: item.conditionGrade,
                      platform: item.source.displayName,
                      descriptionSnippet:
                        item.descriptionRaw?.slice(0, 400) ?? null,
                    })),
                  })),
                }),
              },
            ],
          });

          const parsedGroups = Array.isArray(execution.data.groups)
            ? (execution.data.groups as DuplicateVerdict[])
            : [];
          const byGroupId = new Map(
            parsedGroups.map((entry) => [entry.groupId, entry]),
          );
          for (const group of pendingGroups) {
            if (persistedGroupIds.has(group.groupId)) continue;
            const verdict = byGroupId.get(group.groupId);
            if (!verdict) continue;
            const validIds = new Set(group.items.map((item) => item.id));
            const canonicalId =
              verdict.canonicalItemId && validIds.has(verdict.canonicalItemId)
                ? verdict.canonicalItemId
                : group.items[0]!.id;
            const dupIds = verdict.duplicateItemIds.filter(
              (id) => validIds.has(id) && id !== canonicalId,
            );
            const isConfirmedDuplicate =
              verdict.sameProduct &&
              verdict.confidence >= 0.8 &&
              dupIds.length > 0;

            for (const member of group.items) {
              await this.prisma.itemClassification.create({
                data: {
                  itemId: member.id,
                  classifierType: FILLER_CLASSIFIER_TYPES.duplicate_detection,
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
                  itemId_status: { itemId: canonicalId, status: "pending" },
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
            processedItems += group.items.length;
          }
          return parsedGroups;
        },
        { minBatchSize: 1, allowPartialResults: true, shouldContinue },
      );

      for (const failedGroup of outcome.failedItems) {
        const reason =
          failedGroup.error instanceof Error
            ? failedGroup.error.message
            : String(failedGroup.error);
        for (const member of failedGroup.item.items) {
          await this.recordFailedAttemptMarker(
            member.id,
            FILLER_FAILURE_CLASSIFIER_TYPES.duplicate_detection,
            reason,
            now,
          );
        }
      }
      failed += outcome.failedItems.length;
      splits += outcome.splits;
      requests += outcome.requests;
      if (outcome.interrupted) {
        interrupted = true;
        break;
      }
    }

    return {
      kind: "duplicate_detection",
      quotaState,
      processed: processedItems,
      failed,
      splits,
      requests,
      interrupted,
      details: {
        singletonsMarked: singletons.length,
        groupsEvaluated: selectedGroups.length,
        duplicatesFlagged,
      },
    };
  }

  private async runMarketContent(
    cfg: FillerConfig,
    quotaState: GatewayQuotaState,
    shouldContinue?: () => boolean,
    now = new Date(),
  ): Promise<FillerRunResult> {
    const nowMs = now.getTime();
    for (const [key, until] of this.failedMarketTargetCooldowns.entries()) {
      if (until <= nowMs) this.failedMarketTargetCooldowns.delete(key);
    }

    const dayStart = utcDayStart(now);
    const weekStart = utcWeekStart(now);
    const targets: Array<{
      kind: "price_guide" | "weekly_report";
      segment: MarketSegmentSpec;
      period: string;
      periodStart: Date;
      periodEnd: Date;
    }> = [];

    for (const segment of MARKET_CONTENT_SEGMENTS) {
      targets.push({
        kind: "price_guide",
        segment,
        period: `price_guide:${segment.key}`,
        periodStart: dayStart,
        periodEnd: new Date(dayStart.getTime() + 86_400_000),
      });
      targets.push({
        kind: "weekly_report",
        segment,
        period: `weekly_report:${segment.key}`,
        periodStart: weekStart,
        periodEnd: new Date(weekStart.getTime() + 7 * 86_400_000),
      });
    }

    let generated = 0;
    let failed = 0;
    let requests = 0;
    let targetsSkippedCooldown = 0;
    let interrupted = false;
    let attempts = 0;
    const maxAttempts = Math.min(
      targets.length,
      Math.max(cfg.marketSegmentsPerCycle + 4, cfg.marketSegmentsPerCycle * 2),
    );

    for (const target of targets) {
      if (generated >= cfg.marketSegmentsPerCycle || attempts >= maxAttempts) {
        break;
      }
      if (shouldContinue && !shouldContinue()) {
        interrupted = true;
        break;
      }
      const cooldownKey = `${target.period}:${target.periodStart.toISOString()}`;
      const cooledUntil = this.failedMarketTargetCooldowns.get(cooldownKey);
      if (cooledUntil !== undefined && cooledUntil > nowMs) {
        targetsSkippedCooldown += 1;
        continue;
      }

      const existing = await this.prisma.aiBrief.findUnique({
        where: {
          period_periodStart: {
            period: target.period,
            periodStart: target.periodStart,
          },
        },
        select: { id: true },
      });
      if (existing) continue;

      const sampleItems = await this.prisma.item.findMany({
        where: {
          ...publicFillerItemWhere(),
          ...target.segment.where,
        },
        select: {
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
        },
        orderBy: [{ detectedAt: "desc" }, { id: "asc" }],
        take: 120,
      });
      if (sampleItems.length < 3) continue;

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
          maxTokens: MEGASEEK_MAX_OUTPUT_TOKENS,
          responseSchema: MARKET_CONTENT_BRIEF_SCHEMA,
          messages: [
            {
              role: "system",
              content:
                '你是日本特摄中古行情研究员。只依据输入的公开在售商品统计与样本，生成简体中文价格指南或周报素材（仅落库供内部审核，不自动发布）。严格引用输入中的真实日元价格区间与样本数，严禁编造未出现的成交价或销量。只输出严格 JSON：{"kind":"price_guide|weekly_report","segmentKey":"...","titleZh":"...","summaryZh":"...","priceGuide":[{"subCategoryZh":"...","priceBandJpy":"...","jianlouThresholdJpy":"...","notesZh":"..."}],"weeklyHighlightsZh":["..."],"risksZh":["..."],"suggestedKeywords":["..."],"confidence":0到1}。',
            },
            {
              role: "user",
              content: JSON.stringify({
                kind: target.kind,
                segmentKey: target.segment.key,
                segmentLabelZh: target.segment.labelZh,
                periodStart: target.periodStart.toISOString(),
                sampleCount: sampleItems.length,
                overallPriceStatsJpy: priceStats,
                toyTypeBreakdown,
                representativeListings: sampleItems.slice(0, 80).map((item) => ({
                  title: item.titleZh || item.titleRaw,
                  titleRaw: item.titleRaw,
                  priceJpy: item.priceCurrent,
                  shippingFeeJpy: item.shippingFee,
                  quantityEst: item.quantityEst,
                  condition: item.conditionGrade,
                  toyType: item.categoryToyType,
                  listingType: item.listingType,
                  platform: item.source.displayName,
                })),
              }),
            },
          ],
        });

        const normalizedResult = {
          ...execution.data,
          kind: target.kind,
          segmentKey:
            typeof execution.data.segmentKey === "string" &&
            execution.data.segmentKey.trim() &&
            execution.data.segmentKey !== "unknown"
              ? execution.data.segmentKey
              : target.segment.key,
          published: false,
          generatedBy: "ai_filler",
          sampleCount: sampleItems.length,
          overallPriceStatsJpy: priceStats,
        };

        await this.prisma.aiBrief.upsert({
          where: {
            period_periodStart: {
              period: target.period,
              periodStart: target.periodStart,
            },
          },
          update: {
            periodEnd: target.periodEnd,
            model: execution.model,
            result: normalizedResult as Prisma.InputJsonValue,
          },
          create: {
            period: target.period,
            periodStart: target.periodStart,
            periodEnd: target.periodEnd,
            model: execution.model,
            result: normalizedResult as Prisma.InputJsonValue,
          },
        });
        this.failedMarketTargetCooldowns.delete(cooldownKey);
        generated += 1;
      } catch (error) {
        const code = extractGatewayErrorCode(error);
        if (code === "AI_BACKGROUND_QUOTA_STOPPED") {
          throw error;
        }
        if (code && MARKET_HARD_STOP_CODES.has(code)) {
          interrupted = true;
          break;
        }
        failed += 1;
        this.failedMarketTargetCooldowns.set(
          cooldownKey,
          target.periodEnd.getTime(),
        );
        this.logger.warn(
          `Market content target ${target.period} (${target.periodStart.toISOString()}) failed; cooling down for period: ${error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200)}`,
        );
        continue;
      }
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
