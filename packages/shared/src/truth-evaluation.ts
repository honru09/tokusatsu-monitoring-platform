// K14: Ground-Truth Dataset, Independent Physical-Unit Splitting,
// Exact Binomial Confidence Lower Bounds, Point-in-Time Candidate Pool
// Reconstruction, IPW Sampling Bias Correction, Blind A/B Evaluation,
// Human Minutes Tracking, and Unsold-Batch-Safe Business Realization.
//
// Hard guarantees:
// - Effective sample count is counted by independent physical-unit cluster,
//   NEVER inflated by duplicate listings or repeated labels.
// - Frozen evaluation set is strictly isolated from dev/val/tuning sets.
// - Zero-error lower bound equals alpha^(1/n) (n=149 -> >=98%, n=299 -> >=99%,
//   n=598 -> >=99.5% at 95% one-sided confidence).
// - High-score-only auditing is explicitly detected and flagged as biased.
// - Zero candidates or zero reviews NEVER cause division by zero / NaN.
// - Unsold inventory batches NEVER count listing/asking prices as revenue.

import { createHash } from "node:crypto";

export type TruthEvaluationSwitches = {
  enabled: boolean;
  shadowMode: boolean;
  confidenceLevel: number;
  defaultPrecisionTarget: number;
  autoLinkPrecisionTarget: number;
};

function parseBoolEnv(
  env: Record<string, string | undefined>,
  name: string,
  fallback: boolean,
): boolean {
  const raw = env[name]?.trim().toLowerCase();
  if (raw === "true" || raw === "1" || raw === "on") return true;
  if (raw === "false" || raw === "0" || raw === "off") return false;
  return fallback;
}

function parseFloatEnv(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function truthEvaluationSwitchesFromEnv(
  env: Record<string, string | undefined> = process.env,
): TruthEvaluationSwitches {
  return {
    enabled: parseBoolEnv(env, "TRUTH_EVALUATION_ENABLED", true),
    shadowMode: parseBoolEnv(env, "TRUTH_EVALUATION_SHADOW", true),
    confidenceLevel: parseFloatEnv(env, "TRUTH_MIN_CONFIDENCE_LEVEL", 0.95),
    defaultPrecisionTarget: parseFloatEnv(
      env,
      "TRUTH_DEFAULT_PRECISION_TARGET",
      0.98,
    ),
    autoLinkPrecisionTarget: parseFloatEnv(
      env,
      "TRUTH_AUTO_LINK_PRECISION_TARGET",
      0.995,
    ),
  };
}

// --- 1. Exact One-Sided Clopper-Pearson Binomial Lower Bound ---

function logFactorial(n: number): number {
  // Exact sum for n <= 2000; Stirling series for larger n.
  if (n <= 1) return 0;
  if (n <= 2000) {
    let acc = 0;
    for (let i = 2; i <= n; i += 1) acc += Math.log(i);
    return acc;
  }
  return (
    n * Math.log(n) -
    n +
    0.5 * Math.log(2 * Math.PI * n) +
    1 / (12 * n) -
    1 / (360 * n * n * n)
  );
}

function binomialUpperTailProb(k: number, n: number, p: number): number {
  // P(X >= k) for X ~ Binomial(n, p)
  if (k <= 0) return 1;
  if (k > n) return 0;
  if (p <= 0) return 0;
  if (p >= 1) return 1;
  const logP = Math.log(p);
  const logQ = Math.log(1 - p);
  const logFactN = logFactorial(n);
  let sum = 0;
  for (let i = k; i <= n; i += 1) {
    const logTerm =
      logFactN -
      logFactorial(i) -
      logFactorial(n - i) +
      i * logP +
      (n - i) * logQ;
    sum += Math.exp(logTerm);
  }
  return Math.min(1, Math.max(0, sum));
}

export interface FieldConfidenceBoundResult {
  field: string;
  effectiveTrials: number;
  successes: number;
  errors: number;
  pointEstimate: number | null;
  confidenceLevel: number;
  lowerBound: number | null;
  targetThreshold: number;
  minZeroErrorSampleNeeded: number;
  status: "passed" | "insufficient_sample" | "below_threshold";
  meetsThreshold: boolean;
  reason: string;
}

/**
 * Exact one-sided Clopper-Pearson lower confidence bound for binomial precision.
 * - For 0 errors (successes === trials > 0): lowerBound = alpha^(1/n)
 *   where alpha = 1 - confidenceLevel (0.05 at 95% confidence).
 * - For >0 errors: solves P(Bin(n, p) >= successes) = alpha via bisection.
 * - For trials === 0: returns null lowerBound and "insufficient_sample" (no /0).
 */
export function computeOneSidedBinomialLowerBound(params: {
  field: string;
  successes: number;
  trials: number;
  confidenceLevel?: number;
  targetThreshold?: number;
}): FieldConfidenceBoundResult {
  const confidenceLevel = params.confidenceLevel ?? 0.95;
  const targetThreshold = params.targetThreshold ?? 0.98;
  const alpha = 1 - confidenceLevel;
  const minZeroErrorSampleNeeded = Math.ceil(
    Math.log(alpha) / Math.log(targetThreshold),
  );

  const trials = Math.max(0, Math.floor(params.trials));
  const successes = Math.max(0, Math.min(trials, Math.floor(params.successes)));
  const errors = trials - successes;

  if (trials === 0) {
    return {
      field: params.field,
      effectiveTrials: 0,
      successes: 0,
      errors: 0,
      pointEstimate: null,
      confidenceLevel,
      lowerBound: null,
      targetThreshold,
      minZeroErrorSampleNeeded,
      status: "insufficient_sample",
      meetsThreshold: false,
      reason: `有效独立样本为 0，至少需要 ${minZeroErrorSampleNeeded} 个零错独立样本才能达到 ${(targetThreshold * 100).toFixed(1)}% 下界（未达标）`,
    };
  }

  let lowerBound: number;
  if (successes === 0) {
    lowerBound = 0;
  } else if (successes === trials) {
    lowerBound = Math.pow(alpha, 1 / trials);
  } else {
    let lo = 0;
    let hi = successes / trials;
    for (let iter = 0; iter < 80; iter += 1) {
      const mid = (lo + hi) / 2;
      const tail = binomialUpperTailProb(successes, trials, mid);
      if (tail > alpha) {
        hi = mid;
      } else {
        lo = mid;
      }
    }
    lowerBound = lo;
  }

  const pointEstimate = successes / trials;
  const meetsThreshold = lowerBound >= targetThreshold;

  let status: FieldConfidenceBoundResult["status"];
  let reason: string;
  if (meetsThreshold) {
    status = "passed";
    reason = `独立样本 n=${trials}（错 ${errors}），${Math.round(confidenceLevel * 100)}% 单侧下界 ${(lowerBound * 100).toFixed(2)}% >= ${(targetThreshold * 100).toFixed(1)}%（达标）`;
  } else if (trials < minZeroErrorSampleNeeded) {
    status = "insufficient_sample";
    reason = `样本不足（未达标）：当前独立样本 n=${trials} < 零错最低要求 ${minZeroErrorSampleNeeded}，单侧下界仅 ${(lowerBound * 100).toFixed(2)}%`;
  } else {
    status = "below_threshold";
    reason = `精确率下界未达标：n=${trials}（错 ${errors}），单侧下界 ${(lowerBound * 100).toFixed(2)}% < ${(targetThreshold * 100).toFixed(1)}%`;
  }

  return {
    field: params.field,
    effectiveTrials: trials,
    successes,
    errors,
    pointEstimate,
    confidenceLevel,
    lowerBound,
    targetThreshold,
    minZeroErrorSampleNeeded,
    status,
    meetsThreshold,
    reason,
  };
}

// --- 2. Ground-Truth Sample Partitioning, Duplicate-Label & Leakage Checks ---

export type TruthSplitName = "dev" | "val" | "frozen";

export interface TruthLabelInput {
  labelId: string;
  itemId: string;
  physicalUnitGroupId: string;
  productModelKey?: string | null;
  sourceKey: string;
  stratum?: string | null;
  field: string;
  predictedValue: string | null;
  groundTruthValue: string | null;
  annotatorId: string;
  labeledAt: string;
  arbitratedValue?: string | null;
}

export interface ConsolidatedClusterLabel {
  physicalUnitGroupId: string;
  productModelKey: string | null;
  sourceKey: string;
  stratum: string;
  field: string;
  itemIds: string[];
  predictedValue: string | null;
  resolvedTruthValue: string | null;
  annotators: string[];
  status: "agreed" | "single_annotator" | "disputed" | "arbitrated";
  isCorrect: boolean | null;
  duplicateListingsCollapsed: number;
  duplicateLabelsCollapsed: number;
}

export function consolidateTruthLabelsByPhysicalCluster(
  labels: readonly TruthLabelInput[],
): {
  consolidated: ConsolidatedClusterLabel[];
  totalRawLabels: number;
  duplicateLabelsCollapsed: number;
  duplicateListingsCollapsed: number;
  disputedCount: number;
  dualAnnotatedCount: number;
  dualAgreementRate: number | null;
} {
  // Group by (physicalUnitGroupId, field)
  const grouped = new Map<string, TruthLabelInput[]>();
  for (const label of labels) {
    const key = `${label.physicalUnitGroupId}::${label.field}`;
    const list = grouped.get(key) ?? [];
    list.push(label);
    grouped.set(key, list);
  }

  const consolidated: ConsolidatedClusterLabel[] = [];
  let duplicateLabelsCollapsed = 0;
  let duplicateListingsCollapsed = 0;
  let disputedCount = 0;
  let dualAnnotatedCount = 0;
  let dualAgreedCount = 0;

  for (const entries of grouped.values()) {
    const sorted = [...entries].sort((a, b) =>
      a.labeledAt.localeCompare(b.labeledAt),
    );
    const uniqueItems = [...new Set(sorted.map((e) => e.itemId))];
    const listingDupes = Math.max(0, uniqueItems.length - 1);
    duplicateListingsCollapsed += listingDupes;

    // Collapse repeated labels from the SAME annotator on the same cluster+field (keep latest)
    const latestByAnnotator = new Map<string, TruthLabelInput>();
    for (const entry of sorted) {
      if (latestByAnnotator.has(entry.annotatorId)) {
        duplicateLabelsCollapsed += 1;
      }
      latestByAnnotator.set(entry.annotatorId, entry);
    }

    const perAnnotator = [...latestByAnnotator.values()];
    const annotators = perAnnotator.map((e) => e.annotatorId).sort();
    const truthValues = [
      ...new Set(perAnnotator.map((e) => e.groundTruthValue ?? "__NULL__")),
    ];
    const arbitratedEntry = [...sorted]
      .reverse()
      .find((e) => e.arbitratedValue !== undefined);

    let status: ConsolidatedClusterLabel["status"];
    let resolvedTruthValue: string | null;

    if (arbitratedEntry && arbitratedEntry.arbitratedValue !== undefined) {
      status = "arbitrated";
      resolvedTruthValue = arbitratedEntry.arbitratedValue;
      if (perAnnotator.length >= 2) {
        dualAnnotatedCount += 1;
        if (truthValues.length === 1) dualAgreedCount += 1;
      }
    } else if (perAnnotator.length >= 2) {
      dualAnnotatedCount += 1;
      if (truthValues.length === 1) {
        status = "agreed";
        dualAgreedCount += 1;
        resolvedTruthValue = perAnnotator[0]!.groundTruthValue;
      } else {
        status = "disputed";
        disputedCount += 1;
        resolvedTruthValue = null;
      }
    } else {
      status = "single_annotator";
      resolvedTruthValue = perAnnotator[0]!.groundTruthValue;
    }

    const latest = sorted[sorted.length - 1]!;
    const isCorrect =
      status === "disputed"
        ? null
        : latest.predictedValue === resolvedTruthValue;

    consolidated.push({
      physicalUnitGroupId: latest.physicalUnitGroupId,
      productModelKey: latest.productModelKey ?? null,
      sourceKey: latest.sourceKey,
      stratum: latest.stratum ?? "default",
      field: latest.field,
      itemIds: uniqueItems,
      predictedValue: latest.predictedValue,
      resolvedTruthValue,
      annotators,
      status,
      isCorrect,
      duplicateListingsCollapsed: listingDupes,
      duplicateLabelsCollapsed: entries.length - perAnnotator.length,
    });
  }

  return {
    consolidated,
    totalRawLabels: labels.length,
    duplicateLabelsCollapsed,
    duplicateListingsCollapsed,
    disputedCount,
    dualAnnotatedCount,
    dualAgreementRate:
      dualAnnotatedCount > 0 ? dualAgreedCount / dualAnnotatedCount : null,
  };
}

export interface TruthPartitionResult {
  dev: ConsolidatedClusterLabel[];
  val: ConsolidatedClusterLabel[];
  frozen: ConsolidatedClusterLabel[];
  splitByClusterId: Record<string, TruthSplitName>;
  physicalClusterLeakCount: number;
  sameModelOverlapCount: number;
  sameModelOverlapKeys: string[];
  isolatedByProductModel: boolean;
}

function deterministicBucket(seed: string): number {
  const digest = createHash("sha256").update(seed).digest();
  const num = digest.readUInt32BE(0);
  return num / 0xffffffff;
}

/**
 * Splits truth samples into dev / val / frozen (default 50% / 25% / 25% = 300/150/150).
 * - Always assigns by independent physicalUnitGroupId (never splits one physical unit).
 * - When isolateByProductModel=true, assigns by productModelKey so same-model
 *   listings NEVER leak between dev/val and frozen (unseen-edition stress split).
 */
export function partitionTruthSetByPhysicalCluster(
  records: readonly ConsolidatedClusterLabel[],
  options: {
    devRatio?: number;
    valRatio?: number;
    isolateByProductModel?: boolean;
    salt?: string;
  } = {},
): TruthPartitionResult {
  const devRatio = options.devRatio ?? 0.5;
  const valRatio = options.valRatio ?? 0.25;
  const isolateByProductModel = options.isolateByProductModel ?? false;
  const salt = options.salt ?? "k14-truth-v1";

  const splitByGroupKey = new Map<string, TruthSplitName>();
  const splitByClusterId: Record<string, TruthSplitName> = {};

  const dev: ConsolidatedClusterLabel[] = [];
  const val: ConsolidatedClusterLabel[] = [];
  const frozen: ConsolidatedClusterLabel[] = [];

  for (const record of records) {
    const groupKey =
      isolateByProductModel && record.productModelKey
        ? `model:${record.productModelKey}`
        : `unit:${record.physicalUnitGroupId}`;

    let split = splitByGroupKey.get(groupKey);
    if (!split) {
      const r = deterministicBucket(`${salt}:${record.sourceKey}:${groupKey}`);
      split = r < devRatio ? "dev" : r < devRatio + valRatio ? "val" : "frozen";
      splitByGroupKey.set(groupKey, split);
    }

    splitByClusterId[record.physicalUnitGroupId] = split;
    if (split === "dev") dev.push(record);
    else if (split === "val") val.push(record);
    else frozen.push(record);
  }

  // Verify physical-unit leakage = 0
  const devUnits = new Set(dev.map((r) => r.physicalUnitGroupId));
  const valUnits = new Set(val.map((r) => r.physicalUnitGroupId));
  const frozenUnits = new Set(frozen.map((r) => r.physicalUnitGroupId));
  let physicalClusterLeakCount = 0;
  for (const u of devUnits) {
    if (valUnits.has(u) || frozenUnits.has(u)) physicalClusterLeakCount += 1;
  }
  for (const u of valUnits) {
    if (frozenUnits.has(u)) physicalClusterLeakCount += 1;
  }

  // Measure same-model overlap between train/val and frozen
  const nonFrozenModels = new Set(
    [...dev, ...val]
      .map((r) => r.productModelKey)
      .filter((k): k is string => Boolean(k)),
  );
  const frozenModels = new Set(
    frozen
      .map((r) => r.productModelKey)
      .filter((k): k is string => Boolean(k)),
  );
  const sameModelOverlapKeys = [...frozenModels].filter((k) =>
    nonFrozenModels.has(k),
  );

  return {
    dev,
    val,
    frozen,
    splitByClusterId,
    physicalClusterLeakCount,
    sameModelOverlapCount: sameModelOverlapKeys.length,
    sameModelOverlapKeys,
    isolatedByProductModel: isolateByProductModel,
  };
}

export function assertFrozenSetIsolation(params: {
  frozenClusterIds: ReadonlySet<string>;
  tuningOrTrainingClusterIds: ReadonlyArray<string>;
  frozenModelKeys?: ReadonlySet<string>;
  tuningOrTrainingModelKeys?: ReadonlyArray<string>;
}): {
  isolated: boolean;
  leakedClusterIds: string[];
  leakedModelKeys: string[];
} {
  const leakedClusterIds = params.tuningOrTrainingClusterIds.filter((id) =>
    params.frozenClusterIds.has(id),
  );
  const leakedModelKeys =
    params.frozenModelKeys && params.tuningOrTrainingModelKeys
      ? params.tuningOrTrainingModelKeys.filter((k) =>
          params.frozenModelKeys!.has(k),
        )
      : [];
  return {
    isolated: leakedClusterIds.length === 0 && leakedModelKeys.length === 0,
    leakedClusterIds: [...new Set(leakedClusterIds)],
    leakedModelKeys: [...new Set(leakedModelKeys)],
  };
}

// --- 3. Point-in-Time Candidate Pool, Sampling Probability & IPW Bias Guard ---

export interface CandidatePoolRecord {
  itemId: string;
  physicalUnitGroupId: string;
  sourceKey: string;
  detectedAt: string;
  visibleAtAsOf?: boolean;
  score: number | null;
  poolDisposition: "shown_top_k" | "below_cutoff" | "rejected_by_filter";
  rejectionReason?: string | null;
  /** Probability in (0, 1] that this item was selected for human review. */
  samplingProbability: number | null;
  audited: boolean;
  humanConfirmedGood: boolean | null;
}

export interface PointInTimePoolEvaluation {
  asOf: string;
  totalPoolCandidates: number;
  excludedFutureCandidates: number;
  shownCount: number;
  rejectedOrBelowCutoffCount: number;
  auditedShownCount: number;
  auditedRejectedCount: number;
  highScoreOnlyBiasDetected: boolean;
  biasWarnings: string[];
  naivePrecision: number | null;
  ipwEstimatedTrueGoodCount: number | null;
  ipwEstimatedMissedGoodCount: number | null;
  ipwEstimatedRecall: number | null;
  status: "ready" | "no_candidates" | "biased_sampling";
}

export function reconstructAndEvaluateCandidatePool(
  candidates: readonly CandidatePoolRecord[],
  asOf: Date,
): PointInTimePoolEvaluation {
  const asOfMs = asOf.getTime();
  const visible: CandidatePoolRecord[] = [];
  let excludedFutureCandidates = 0;

  for (const c of candidates) {
    const detMs = Date.parse(c.detectedAt);
    if (Number.isFinite(detMs) && detMs > asOfMs) {
      excludedFutureCandidates += 1;
      continue;
    }
    if (c.visibleAtAsOf === false) {
      excludedFutureCandidates += 1;
      continue;
    }
    visible.push(c);
  }

  if (visible.length === 0) {
    return {
      asOf: asOf.toISOString(),
      totalPoolCandidates: 0,
      excludedFutureCandidates,
      shownCount: 0,
      rejectedOrBelowCutoffCount: 0,
      auditedShownCount: 0,
      auditedRejectedCount: 0,
      highScoreOnlyBiasDetected: false,
      biasWarnings: ["该时点候选池为空（无候选时不除零）"],
      naivePrecision: null,
      ipwEstimatedTrueGoodCount: null,
      ipwEstimatedMissedGoodCount: null,
      ipwEstimatedRecall: null,
      status: "no_candidates",
    };
  }

  const shown = visible.filter((c) => c.poolDisposition === "shown_top_k");
  const rejected = visible.filter((c) => c.poolDisposition !== "shown_top_k");

  const auditedShown = shown.filter(
    (c) => c.audited && c.humanConfirmedGood !== null,
  );
  const auditedRejected = rejected.filter(
    (c) => c.audited && c.humanConfirmedGood !== null,
  );

  const biasWarnings: string[] = [];
  let highScoreOnlyBiasDetected = false;

  if (rejected.length > 0 && auditedRejected.length === 0) {
    highScoreOnlyBiasDetected = true;
    biasWarnings.push(
      `只审高分偏差：被过滤/阈值下候选有 ${rejected.length} 件但抽审 0 件，无法无偏估算漏报率`,
    );
  }
  const missingProbAudited = [...auditedShown, ...auditedRejected].filter(
    (c) =>
      c.samplingProbability == null ||
      !Number.isFinite(c.samplingProbability) ||
      c.samplingProbability <= 0 ||
      c.samplingProbability > 1,
  );
  if (missingProbAudited.length > 0) {
    highScoreOnlyBiasDetected = true;
    biasWarnings.push(
      `有 ${missingProbAudited.length} 条已审样本缺少有效抽样概率 (0, 1]，逆概率加权不可计算`,
    );
  }

  const naivePrecision =
    auditedShown.length > 0
      ? auditedShown.filter((c) => c.humanConfirmedGood === true).length /
        auditedShown.length
      : null;

  let ipwEstimatedTrueGoodCount: number | null = null;
  let ipwEstimatedMissedGoodCount: number | null = null;
  let ipwEstimatedRecall: number | null = null;

  if (!highScoreOnlyBiasDetected && auditedShown.length > 0) {
    const shownGoodWeighted = auditedShown.reduce(
      (sum, c) =>
        sum + (c.humanConfirmedGood ? 1 / (c.samplingProbability ?? 1) : 0),
      0,
    );
    const rejectedGoodWeighted = auditedRejected.reduce(
      (sum, c) =>
        sum + (c.humanConfirmedGood ? 1 / (c.samplingProbability ?? 1) : 0),
      0,
    );
    const totalGoodWeighted = shownGoodWeighted + rejectedGoodWeighted;
    ipwEstimatedTrueGoodCount = Math.round(totalGoodWeighted * 100) / 100;
    ipwEstimatedMissedGoodCount = Math.round(rejectedGoodWeighted * 100) / 100;
    ipwEstimatedRecall =
      totalGoodWeighted > 0 ? shownGoodWeighted / totalGoodWeighted : null;
  }

  return {
    asOf: asOf.toISOString(),
    totalPoolCandidates: visible.length,
    excludedFutureCandidates,
    shownCount: shown.length,
    rejectedOrBelowCutoffCount: rejected.length,
    auditedShownCount: auditedShown.length,
    auditedRejectedCount: auditedRejected.length,
    highScoreOnlyBiasDetected,
    biasWarnings,
    naivePrecision,
    ipwEstimatedTrueGoodCount,
    ipwEstimatedMissedGoodCount,
    ipwEstimatedRecall,
    status: highScoreOnlyBiasDetected ? "biased_sampling" : "ready",
  };
}

// --- 4. Blind A/B Top-20 Evaluation ---

export interface StrategyCandidateEntry {
  itemId: string;
  physicalUnitGroupId: string;
  titleRaw: string;
  rank: number;
  board: "japan_value" | "resale_candidate";
}

export interface BlindEvalItem {
  blindId: string;
  itemId: string;
  physicalUnitGroupId: string;
  titleRaw: string;
  board: "japan_value" | "resale_candidate";
  // Hidden strategy attribution stored separately in keyMap, never shown to reviewer
}

export interface BlindEvalPacket {
  packetId: string;
  asOf: string;
  board: "japan_value" | "resale_candidate";
  targetTopK: number;
  strategyHidden: true;
  items: BlindEvalItem[];
  /** Internal key map kept server-side until grading completes. */
  keyMap: Record<
    string,
    {
      inBaseline: boolean;
      inChallenger: boolean;
      baselineRank: number | null;
      challengerRank: number | null;
    }
  >;
}

export function createBlindEvalPacket(params: {
  packetId: string;
  asOf: string;
  board: "japan_value" | "resale_candidate";
  targetTopK?: number;
  baselineTopK: readonly StrategyCandidateEntry[];
  challengerTopK: readonly StrategyCandidateEntry[];
}): BlindEvalPacket {
  const targetTopK = params.targetTopK ?? 20;
  const merged = new Map<
    string,
    {
      itemId: string;
      physicalUnitGroupId: string;
      titleRaw: string;
      inBaseline: boolean;
      inChallenger: boolean;
      baselineRank: number | null;
      challengerRank: number | null;
    }
  >();

  for (const entry of params.baselineTopK.slice(0, targetTopK)) {
    const existing = merged.get(entry.physicalUnitGroupId);
    if (!existing) {
      merged.set(entry.physicalUnitGroupId, {
        itemId: entry.itemId,
        physicalUnitGroupId: entry.physicalUnitGroupId,
        titleRaw: entry.titleRaw,
        inBaseline: true,
        inChallenger: false,
        baselineRank: entry.rank,
        challengerRank: null,
      });
    }
  }
  for (const entry of params.challengerTopK.slice(0, targetTopK)) {
    const existing = merged.get(entry.physicalUnitGroupId);
    if (!existing) {
      merged.set(entry.physicalUnitGroupId, {
        itemId: entry.itemId,
        physicalUnitGroupId: entry.physicalUnitGroupId,
        titleRaw: entry.titleRaw,
        inBaseline: false,
        inChallenger: true,
        baselineRank: null,
        challengerRank: entry.rank,
      });
    } else {
      existing.inChallenger = true;
      existing.challengerRank = entry.rank;
    }
  }

  // Deterministic blind shuffle
  const entries = [...merged.values()].sort((a, b) => {
    const ha = deterministicBucket(`${params.packetId}:${a.physicalUnitGroupId}`);
    const hb = deterministicBucket(`${params.packetId}:${b.physicalUnitGroupId}`);
    return ha - hb;
  });

  const items: BlindEvalItem[] = [];
  const keyMap: BlindEvalPacket["keyMap"] = {};

  entries.forEach((entry, idx) => {
    const blindId = `blind_${idx + 1}_${createHash("sha256")
      .update(`${params.packetId}:${entry.physicalUnitGroupId}`)
      .digest("hex")
      .slice(0, 8)}`;
    items.push({
      blindId,
      itemId: entry.itemId,
      physicalUnitGroupId: entry.physicalUnitGroupId,
      titleRaw: entry.titleRaw,
      board: params.board,
    });
    keyMap[blindId] = {
      inBaseline: entry.inBaseline,
      inChallenger: entry.inChallenger,
      baselineRank: entry.baselineRank,
      challengerRank: entry.challengerRank,
    };
  });

  return {
    packetId: params.packetId,
    asOf: params.asOf,
    board: params.board,
    targetTopK,
    strategyHidden: true,
    items,
    keyMap,
  };
}

export type BlindGrade = "approved" | "rejected" | "unreviewed";

export interface StrategyBlindSummary {
  displayedCount: number;
  reviewedCount: number;
  unreviewedCount: number;
  approvedCount: number;
  hitRate: number | null;
  fillRate: number;
  missedHighValueCount: number;
}

export function scoreBlindEvalPacket(
  packet: BlindEvalPacket,
  grades: Record<string, BlindGrade>,
): {
  packetId: string;
  baseline: StrategyBlindSummary;
  challenger: StrategyBlindSummary;
  hitRateDelta: number | null;
  approvedCountDelta: number;
} {
  const summarize = (which: "baseline" | "challenger"): StrategyBlindSummary => {
    let displayedCount = 0;
    let reviewedCount = 0;
    let unreviewedCount = 0;
    let approvedCount = 0;
    let missedHighValueCount = 0;

    for (const item of packet.items) {
      const key = packet.keyMap[item.blindId];
      if (!key) continue;
      const inThis = which === "baseline" ? key.inBaseline : key.inChallenger;
      const inOther = which === "baseline" ? key.inChallenger : key.inBaseline;
      const grade = grades[item.blindId] ?? "unreviewed";

      if (inThis) {
        displayedCount += 1;
        if (grade === "unreviewed") {
          unreviewedCount += 1;
        } else {
          reviewedCount += 1;
          if (grade === "approved") approvedCount += 1;
        }
      } else if (inOther && grade === "approved") {
        missedHighValueCount += 1;
      }
    }

    return {
      displayedCount,
      reviewedCount,
      unreviewedCount,
      approvedCount,
      // Unreviewed items are NEVER counted as bad; 0 reviewed -> null (no /0)
      hitRate: reviewedCount > 0 ? approvedCount / reviewedCount : null,
      fillRate: packet.targetTopK > 0 ? displayedCount / packet.targetTopK : 0,
      missedHighValueCount,
    };
  };

  const baseline = summarize("baseline");
  const challenger = summarize("challenger");
  const hitRateDelta =
    baseline.hitRate !== null && challenger.hitRate !== null
      ? challenger.hitRate - baseline.hitRate
      : null;

  return {
    packetId: packet.packetId,
    baseline,
    challenger,
    hitRateDelta,
    approvedCountDelta: challenger.approvedCount - baseline.approvedCount,
  };
}

// --- 5. Human Minutes & Productivity Metrics ---

export interface HumanMinutesInput {
  confirmedIndependentUnits: number;
  activeReviewMinutes: number;
  correctionMinutes: number;
  maintenanceMinutes: number;
  baselineMinutesForSameVolume: number;
  itemsAuditedCount: number;
}

export interface HumanMinutesMetrics {
  confirmedIndependentUnits: number;
  totalHumanMinutes: number;
  validCandidatesPerHour: number | null;
  minutesPer100Items: number | null;
  netSavedMinutes: number;
}

export function computeHumanMinutesMetrics(
  input: HumanMinutesInput,
): HumanMinutesMetrics {
  const totalHumanMinutes =
    Math.max(0, input.activeReviewMinutes) +
    Math.max(0, input.correctionMinutes) +
    Math.max(0, input.maintenanceMinutes);
  const validCandidatesPerHour =
    input.activeReviewMinutes > 0
      ? Math.round(
          (input.confirmedIndependentUnits / (input.activeReviewMinutes / 60)) *
            100,
        ) / 100
      : null;
  const minutesPer100Items =
    input.itemsAuditedCount > 0
      ? Math.round(
          ((totalHumanMinutes / input.itemsAuditedCount) * 100) * 100,
        ) / 100
      : null;
  const netSavedMinutes =
    Math.round((input.baselineMinutesForSameVolume - totalHumanMinutes) * 100) /
    100;

  return {
    confirmedIndependentUnits: input.confirmedIndependentUnits,
    totalHumanMinutes,
    validCandidatesPerHour,
    minutesPer100Items,
    netSavedMinutes,
  };
}

// --- 6. Business Batch Realization (Unsold Batches NEVER Count Revenue) ---

export interface ProcurementBatchRecord {
  batchId: string;
  sourceKey: string;
  purchasedAt: string;
  purchaseCostJpy: number;
  initialQuantity: number;
  soldQuantity: number;
  remainingQuantity: number;
  /** Actual realized sales revenue from confirmed sales ONLY. */
  realizedSalesJpy: number;
  /** Asking / listing price of unsold inventory (MUST NEVER be counted as revenue!). */
  unsoldAskingPriceJpy?: number | null;
  returnLossJpy?: number;
  /** Partner payer split (wang/long) — for reconciliation only, NEVER double-counts batch. */
  payerSplit?: Record<string, number> | null;
}

export interface BatchRealizationReport {
  windowDays: 30 | 60 | 90;
  asOf: string;
  batchCount: number;
  soldOrPartialBatchCount: number;
  unsoldBatchCount: number;
  totalPurchaseCostJpy: number;
  realizedRevenueJpy: number;
  realizedCostOfGoodsSoldJpy: number;
  realizedReturnLossJpy: number;
  realizedContributionJpy: number;
  unsoldCapitalTiedUpJpy: number;
  unsoldUnitRatio: number | null;
  unsoldAskingPriceExcludedFromRevenueJpy: number;
}

export function evaluateProcurementBatchRealization(
  batches: readonly ProcurementBatchRecord[],
  options: {
    windowDays: 30 | 60 | 90;
    asOf?: Date;
  },
): BatchRealizationReport {
  const asOf = options.asOf ?? new Date();
  const cutoffMs = asOf.getTime() - options.windowDays * 86_400_000;

  // Dedupe by batchId so payer splits never double-count a procurement batch
  const uniqueBatches = new Map<string, ProcurementBatchRecord>();
  for (const batch of batches) {
    const purchasedMs = Date.parse(batch.purchasedAt);
    if (
      Number.isFinite(purchasedMs) &&
      (purchasedMs < cutoffMs || purchasedMs > asOf.getTime())
    ) {
      continue;
    }
    if (!uniqueBatches.has(batch.batchId)) {
      uniqueBatches.set(batch.batchId, batch);
    }
  }

  let soldOrPartialBatchCount = 0;
  let unsoldBatchCount = 0;
  let totalPurchaseCostJpy = 0;
  let realizedRevenueJpy = 0;
  let realizedCostOfGoodsSoldJpy = 0;
  let realizedReturnLossJpy = 0;
  let unsoldCapitalTiedUpJpy = 0;
  let totalInitialUnits = 0;
  let totalRemainingUnits = 0;
  let unsoldAskingPriceExcludedFromRevenueJpy = 0;

  for (const b of uniqueBatches.values()) {
    const initQty = Math.max(0, b.initialQuantity);
    const soldQty = Math.max(0, Math.min(initQty, b.soldQuantity));
    const remQty = Math.max(0, b.remainingQuantity);
    totalInitialUnits += initQty;
    totalRemainingUnits += remQty;
    totalPurchaseCostJpy += b.purchaseCostJpy;

    const unitCost = initQty > 0 ? b.purchaseCostJpy / initQty : b.purchaseCostJpy;
    const cogs = Math.round(unitCost * soldQty);
    const unsoldCost = Math.max(0, b.purchaseCostJpy - cogs);

    if (soldQty === 0) {
      unsoldBatchCount += 1;
      unsoldCapitalTiedUpJpy += b.purchaseCostJpy;
      // HARD RULE: Unsold batches NEVER count revenue, even if asking price or
      // stale realizedSalesJpy was erroneously attached.
      if (b.unsoldAskingPriceJpy && b.unsoldAskingPriceJpy > 0) {
        unsoldAskingPriceExcludedFromRevenueJpy += b.unsoldAskingPriceJpy;
      }
      continue;
    }

    soldOrPartialBatchCount += 1;
    realizedRevenueJpy += Math.max(0, b.realizedSalesJpy);
    realizedCostOfGoodsSoldJpy += cogs;
    realizedReturnLossJpy += Math.max(0, b.returnLossJpy ?? 0);
    unsoldCapitalTiedUpJpy += unsoldCost;
    if (remQty > 0 && b.unsoldAskingPriceJpy && b.unsoldAskingPriceJpy > 0) {
      unsoldAskingPriceExcludedFromRevenueJpy += b.unsoldAskingPriceJpy;
    }
  }

  const realizedContributionJpy =
    realizedRevenueJpy - realizedCostOfGoodsSoldJpy - realizedReturnLossJpy;

  return {
    windowDays: options.windowDays,
    asOf: asOf.toISOString(),
    batchCount: uniqueBatches.size,
    soldOrPartialBatchCount,
    unsoldBatchCount,
    totalPurchaseCostJpy,
    realizedRevenueJpy,
    realizedCostOfGoodsSoldJpy,
    realizedReturnLossJpy,
    realizedContributionJpy,
    unsoldCapitalTiedUpJpy,
    unsoldUnitRatio:
      totalInitialUnits > 0 ? totalRemainingUnits / totalInitialUnits : null,
    unsoldAskingPriceExcludedFromRevenueJpy,
  };
}
