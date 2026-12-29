// K12: Comparable Market Valuation & Strictly-Local Cost / Stress Scenario Engine
//
// Depends on:
// - K10 physical-unit layering (exclude self, relists, and cross-platform duplicates)
// - K11 E1-E4 price & sold-event stratification (event-time point-in-time cutoff,
//   no future time leakage, fee-basis separation, unknown preservation)
//
// Hard guarantees:
// - Sample-size boundaries: 0 (none) / 1..4 (case_only) / 5..9 (low_confidence_range,
//   no auto-recommend) / >=10 (reliable_quantiles P25/P50/P75).
// - All cost & margin calculations run 100% deterministically locally; NO private
//   inputs ever leave the local service or touch external AI providers.

import {
  buildPhysicalUnitClusterMap,
  type SharedPhysicalUnitLink,
} from "./entity-layering-state.js";
import type {
  PriceEventAuditRecord,
  ShippingFeeBasis,
} from "./price-event-audit.js";

export type MarketValuationSwitches = {
  enabled: boolean;
  shadowMode: boolean;
  chinaSourceEnabled: boolean;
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

export function marketValuationSwitchesFromEnv(
  env: Record<string, string | undefined> = process.env,
): MarketValuationSwitches {
  return {
    enabled: parseBoolEnv(env, "MARKET_VALUATION_V2_ENABLED", true),
    shadowMode: parseBoolEnv(env, "MARKET_VALUATION_V2_SHADOW", true),
    chinaSourceEnabled:
      parseBoolEnv(env, "CHINA_MARKET_COMPARISON_ENABLED", false) &&
      parseBoolEnv(env, "CHINA_MARKET_COMPARISON_AUTHORIZED", false),
  };
}

export interface ComparableSubject {
  itemId: string;
  productId?: string | null;
  sourceKey: string;
  sourceItemId: string;
  listingType?: string | null;
  priceCurrent: number;
  shippingFee?: number | null;
  feeBasis?: ShippingFeeBasis | null;
  productLine?: string | null;
  releaseEdition?: string | null;
  conditionGrade?: string | null;
  saleStructure?: "single" | "set_lot" | "select_one" | "unknown" | null;
  excludeFromCompleteComps?: boolean;
  extractionEvidence?: unknown;
}

export interface ComparableObservation {
  id: string;
  productId?: string | null;
  sourceKey: string;
  sourceItemId: string;
  titleRaw: string;
  priceCurrent: number;
  shippingFee?: number | null;
  conditionGrade?: string | null;
  productLine?: string | null;
  releaseEdition?: string | null;
  saleStructure?: "single" | "set_lot" | "select_one" | "unknown" | null;
  excludeFromCompleteComps?: boolean;
  audit: PriceEventAuditRecord;
  extractionEvidence?: unknown;
}

export type SampleConfidenceTier =
  | "none"
  | "case_only"
  | "low_confidence_range"
  | "reliable_quantiles";

export interface CounterEvidenceItem {
  itemId: string;
  sourceKey: string;
  titleRaw: string;
  priceJpy: number | null;
  reasonCode:
    | "self_excluded"
    | "relist_or_same_physical_unit"
    | "future_time_leak"
    | "version_mismatch"
    | "condition_mismatch"
    | "set_vs_single_mismatch"
    | "incomplete_or_box_only"
    | "fee_basis_mismatch"
    | "e4_invalid_or_withdrawn"
    | "boundary_uncertain"
    | "iqr_outlier";
  reasonDetail: string;
}

export interface ComparableBucketMetrics {
  sampleCount: number;
  confidenceTier: SampleConfidenceTier;
  autoRecommendAllowed: boolean;
  singleSourceOnly: boolean;
  sourcesRepresented: string[];
  rawMedianJpy: number | null;
  iqrClippedCount: number;
  iqrClippedMedianJpy: number | null;
  p25Jpy: number | null;
  p50Jpy: number | null;
  p75Jpy: number | null;
  minJpy: number | null;
  maxJpy: number | null;
  cases: Array<{
    id: string;
    sourceKey: string;
    priceJpy: number;
    conditionGrade: string;
    eventAt: string | null;
    feeBasis: ShippingFeeBasis;
  }>;
  gaps: string[];
}

export interface ComparableMarketValuation {
  contractVersion: "k12-v1";
  asOf: string;
  shadowOnly: boolean;
  windowUsed: "30d" | "90d" | "none";
  subjectComparablePriceJpy: number | null;
  subjectFeeBasis: ShippingFeeBasis;
  e1Summary: ComparableBucketMetrics;
  e2Reference: ComparableBucketMetrics;
  liveAlternatives: Array<{
    id: string;
    sourceKey: string;
    titleRaw: string;
    priceJpy: number;
    feeBasis: ShippingFeeBasis;
    listingType: string;
  }>;
  byCondition: Record<string, ComparableBucketMetrics>;
  japanRelativeDiscount: {
    discountRate: number | null;
    referenceP50Jpy: number | null;
    referenceTier: "E1" | "E2" | null;
    calculable: boolean;
    reason: string;
  };
  excludedFutureLeakCount: number;
  excludedSelfAndRelistCount: number;
  excludedPhysicalDuplicateCount: number;
  counterEvidence: CounterEvidenceItem[];
}

function percentileCont(sorted: readonly number[], p: number): number {
  if (!sorted.length) return 0;
  if (sorted.length === 1) return sorted[0]!;
  const rank = p * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.min(lo + 1, sorted.length - 1);
  const frac = rank - lo;
  return sorted[lo]! * (1 - frac) + sorted[hi]! * frac;
}

function iqrClipValues(values: readonly number[]): {
  clipped: number[];
  outliers: number[];
} {
  if (values.length < 8) return { clipped: [...values], outliers: [] };
  const sorted = [...values].sort((a, b) => a - b);
  const q1 = percentileCont(sorted, 0.25);
  const q3 = percentileCont(sorted, 0.75);
  const iqr = q3 - q1;
  if (iqr <= 0) return { clipped: [...values], outliers: [] };
  const lo = q1 - 1.5 * iqr;
  const hi = q3 + 1.5 * iqr;
  const clipped: number[] = [];
  const outliers: number[] = [];
  for (const v of values) {
    if (v >= lo && v <= hi) clipped.push(v);
    else outliers.push(v);
  }
  return { clipped, outliers };
}

export function classifySampleConfidenceTier(n: number): {
  confidenceTier: SampleConfidenceTier;
  autoRecommendAllowed: boolean;
} {
  if (n <= 0) {
    return { confidenceTier: "none", autoRecommendAllowed: false };
  }
  if (n < 5) {
    return { confidenceTier: "case_only", autoRecommendAllowed: false };
  }
  if (n < 10) {
    return {
      confidenceTier: "low_confidence_range",
      autoRecommendAllowed: false,
    };
  }
  return {
    confidenceTier: "reliable_quantiles",
    autoRecommendAllowed: true,
  };
}

function summarizeBucket(
  rows: readonly {
    id: string;
    sourceKey: string;
    priceJpy: number;
    conditionGrade: string;
    eventAt: string | null;
    feeBasis: ShippingFeeBasis;
  }[],
): ComparableBucketMetrics {
  const n = rows.length;
  const { confidenceTier, autoRecommendAllowed } =
    classifySampleConfidenceTier(n);
  const sourcesRepresented = [...new Set(rows.map((r) => r.sourceKey))].sort();
  const singleSourceOnly = sourcesRepresented.length === 1;
  const prices = rows.map((r) => r.priceJpy).sort((a, b) => a - b);
  const { clipped } = iqrClipValues(prices);
  const clippedSorted = [...clipped].sort((a, b) => a - b);

  const gaps: string[] = [];
  if (n === 0) gaps.push("无可用独立可比成交样本");
  else if (n < 5) gaps.push(`独立样本仅 ${n} 件（不足 5 件），只列个案不给分位数`);
  else if (n < 10)
    gaps.push(`独立样本 ${n} 件（5-9 件），仅给参考范围、低可信，不作自动高优推荐`);
  if (singleSourceOnly && n > 0) {
    gaps.push(`样本均来自单一渠道 (${sourcesRepresented[0]})，存在单站偏差`);
  }

  const rawMedianJpy =
    n > 0 ? Math.round(percentileCont(prices, 0.5)) : null;
  const iqrClippedMedianJpy =
    clippedSorted.length > 0
      ? Math.round(percentileCont(clippedSorted, 0.5))
      : null;

  // Strict boundary enforcement:
  // n = 0..4 -> NO quantiles (p25/p50/p75 all null)
  // n = 5..9 -> reference range (min/max + p50), p25/p75 null, autoRecommendAllowed=false
  // n >= 10 -> full P25/P50/P75 + min/max, autoRecommendAllowed=true
  const p25Jpy =
    n >= 10 ? Math.round(percentileCont(clippedSorted, 0.25)) : null;
  const p50Jpy =
    n >= 5 ? Math.round(percentileCont(clippedSorted, 0.5)) : null;
  const p75Jpy =
    n >= 10 ? Math.round(percentileCont(clippedSorted, 0.75)) : null;
  const minJpy = n >= 5 ? clippedSorted[0]! : null;
  const maxJpy = n >= 5 ? clippedSorted.at(-1)! : null;

  return {
    sampleCount: n,
    confidenceTier,
    autoRecommendAllowed,
    singleSourceOnly,
    sourcesRepresented,
    rawMedianJpy,
    iqrClippedCount: clippedSorted.length,
    iqrClippedMedianJpy,
    p25Jpy,
    p50Jpy,
    p75Jpy,
    minJpy,
    maxJpy,
    cases: rows.slice(0, 20).map((r) => ({ ...r })),
    gaps,
  };
}

function compatibleFeeBasis(
  subjectBasis: ShippingFeeBasis,
  compBasis: ShippingFeeBasis,
): boolean {
  const verifiedLanded = (b: ShippingFeeBasis) =>
    b === "seller_included" || b === "fixed_known";
  if (verifiedLanded(subjectBasis) && verifiedLanded(compBasis)) return true;
  return subjectBasis === compBasis && subjectBasis !== "unknown";
}

function normalizedVersionTag(v: string | null | undefined): string | null {
  if (!v || v === "unknown") return null;
  return v.trim().toLowerCase();
}

/**
 * K12: Evaluates comparable Japan market history for a subject item:
 * - Excludes self and all relists / cross-platform duplicates in subject's cluster.
 * - Deduplicates remaining comps to 1 independent sample per physical-unit cluster.
 * - Strictly enforces point-in-time `asOf` (zero future time leakage!).
 * - Matches version/edition, sale structure, completeness, and fee basis; logs
 *   all excluded records with explicit counter-evidence reasons.
 * - Prefers 30d E1; expands to 90d E1 when 30d E1 < 10.
 */
export function evaluateComparableMarket(
  subject: ComparableSubject,
  observations: readonly ComparableObservation[],
  options: {
    asOf?: Date;
    physicalUnitLinks?: readonly SharedPhysicalUnitLink[];
    requireSameCondition?: boolean;
    shadowOnly?: boolean;
  } = {},
): ComparableMarketValuation {
  const asOf = options.asOf ?? new Date();
  const asOfMs = asOf.getTime();
  const cutoff30Ms = asOfMs - 30 * 86_400_000;
  const cutoff90Ms = asOfMs - 90 * 86_400_000;
  const requireSameCondition = options.requireSameCondition === true;

  const subjectFeeBasis: ShippingFeeBasis =
    subject.feeBasis ??
    (subject.shippingFee === 0
      ? "seller_included"
      : subject.shippingFee != null && subject.shippingFee > 0
        ? "fixed_known"
        : "unknown");
  const subjectComparablePriceJpy =
    subject.listingType !== "auction" &&
    (subjectFeeBasis === "seller_included" || subjectFeeBasis === "fixed_known") &&
    subject.shippingFee != null
      ? subject.priceCurrent + subject.shippingFee
      : null;

  const { clusterRootByItemId } = buildPhysicalUnitClusterMap(
    [
      { id: subject.itemId, extractionEvidence: subject.extractionEvidence },
      ...observations.map((o) => ({
        id: o.id,
        extractionEvidence: o.extractionEvidence,
      })),
    ],
    options.physicalUnitLinks ?? [],
  );
  const subjectClusterRoot =
    clusterRootByItemId.get(subject.itemId) ?? subject.itemId;

  const subjectLine = normalizedVersionTag(subject.productLine);
  const subjectEdition = normalizedVersionTag(subject.releaseEdition);
  const subjectSale = subject.saleStructure ?? "unknown";
  const subjectCond = normalizedVersionTag(subject.conditionGrade);

  const counterEvidence: CounterEvidenceItem[] = [];
  let excludedFutureLeakCount = 0;
  let excludedSelfAndRelistCount = 0;
  let excludedPhysicalDuplicateCount = 0;

  type FilteredComp = {
    id: string;
    clusterRoot: string;
    sourceKey: string;
    titleRaw: string;
    priceJpy: number;
    conditionGrade: string;
    feeBasis: ShippingFeeBasis;
    tier: "E1" | "E2";
    eventMs: number;
    eventAt: string;
  };

  const e1Candidates90: FilteredComp[] = [];
  const e2Candidates90: FilteredComp[] = [];
  const liveAlternatives: ComparableMarketValuation["liveAlternatives"] = [];

  for (const obs of observations) {
    // 1. Exclude self and relists / same physical unit
    if (
      obs.id === subject.itemId ||
      (obs.sourceKey === subject.sourceKey &&
        obs.sourceItemId === subject.sourceItemId)
    ) {
      excludedSelfAndRelistCount += 1;
      counterEvidence.push({
        itemId: obs.id,
        sourceKey: obs.sourceKey,
        titleRaw: obs.titleRaw,
        priceJpy: obs.audit.comparablePriceJpy ?? obs.priceCurrent,
        reasonCode: "self_excluded",
        reasonDetail: "被估对象自身，强制排除",
      });
      continue;
    }

    const obsClusterRoot = clusterRootByItemId.get(obs.id) ?? obs.id;
    if (obsClusterRoot === subjectClusterRoot) {
      excludedSelfAndRelistCount += 1;
      counterEvidence.push({
        itemId: obs.id,
        sourceKey: obs.sourceKey,
        titleRaw: obs.titleRaw,
        priceJpy: obs.audit.comparablePriceJpy ?? obs.priceCurrent,
        reasonCode: "relist_or_same_physical_unit",
        reasonDetail: "与被估对象属于同一实物或重挂链，排除重复计价",
      });
      continue;
    }

    // 2. Point-in-time anti-time-leakage check!
    const obsObservedMs = obs.audit.observedAt
      ? Date.parse(obs.audit.observedAt)
      : null;
    const exactMs = obs.audit.eventTime.exactAt
      ? Date.parse(obs.audit.eventTime.exactAt)
      : null;
    const intervalEndMs = obs.audit.eventTime.intervalEndAt
      ? Date.parse(obs.audit.eventTime.intervalEndAt)
      : null;
    const intervalStartMs = obs.audit.eventTime.intervalStartAt
      ? Date.parse(obs.audit.eventTime.intervalStartAt)
      : null;

    if (
      (obsObservedMs != null && obsObservedMs > asOfMs) ||
      (exactMs != null && exactMs > asOfMs) ||
      (intervalEndMs != null && intervalEndMs > asOfMs) ||
      (intervalStartMs != null && intervalStartMs > asOfMs)
    ) {
      excludedFutureLeakCount += 1;
      counterEvidence.push({
        itemId: obs.id,
        sourceKey: obs.sourceKey,
        titleRaw: obs.titleRaw,
        priceJpy: obs.audit.comparablePriceJpy ?? obs.priceCurrent,
        reasonCode: "future_time_leak",
        reasonDetail: "成交或观测时间晚于评估时点 asOf，禁止未来信息泄漏",
      });
      continue;
    }

    // 3. E4 never enters
    if (obs.audit.evidenceTier === "E4") {
      counterEvidence.push({
        itemId: obs.id,
        sourceKey: obs.sourceKey,
        titleRaw: obs.titleRaw,
        priceJpy: obs.priceCurrent,
        reasonCode: "e4_invalid_or_withdrawn",
        reasonDetail: obs.audit.reasons[0] ?? "E4 撤回/失败/零元自取，不入统计",
      });
      continue;
    }

    // 4. Version / Edition / Sale Structure / Completeness / Condition filters
    const obsLine = normalizedVersionTag(obs.productLine);
    const obsEdition = normalizedVersionTag(obs.releaseEdition);
    if (
      (subjectLine && obsLine && subjectLine !== obsLine) ||
      (subjectEdition && obsEdition && subjectEdition !== obsEdition)
    ) {
      counterEvidence.push({
        itemId: obs.id,
        sourceKey: obs.sourceKey,
        titleRaw: obs.titleRaw,
        priceJpy: obs.audit.comparablePriceJpy ?? obs.priceCurrent,
        reasonCode: "version_mismatch",
        reasonDetail: `版本/版次不一致 (${obsLine ?? "?"}/${obsEdition ?? "?"} vs ${subjectLine ?? "?"}/${subjectEdition ?? "?"})`,
      });
      continue;
    }

    const obsSale = obs.saleStructure ?? "unknown";
    if (
      (subjectSale === "single" && obsSale === "set_lot") ||
      (subjectSale === "set_lot" && obsSale === "single") ||
      obsSale === "select_one"
    ) {
      counterEvidence.push({
        itemId: obs.id,
        sourceKey: obs.sourceKey,
        titleRaw: obs.titleRaw,
        priceJpy: obs.priceCurrent,
        reasonCode: "set_vs_single_mismatch",
        reasonDetail: `套装/任选其一与单件不可混比 (${obsSale})`,
      });
      continue;
    }

    if (obs.excludeFromCompleteComps && !subject.excludeFromCompleteComps) {
      counterEvidence.push({
        itemId: obs.id,
        sourceKey: obs.sourceKey,
        titleRaw: obs.titleRaw,
        priceJpy: obs.priceCurrent,
        reasonCode: "incomplete_or_box_only",
        reasonDetail: "空箱/缺本体/故障件，排除出完整品可比样本",
      });
      continue;
    }

    const obsCond = normalizedVersionTag(obs.conditionGrade);
    if (requireSameCondition && subjectCond && obsCond && subjectCond !== obsCond) {
      counterEvidence.push({
        itemId: obs.id,
        sourceKey: obs.sourceKey,
        titleRaw: obs.titleRaw,
        priceJpy: obs.audit.comparablePriceJpy ?? obs.priceCurrent,
        reasonCode: "condition_mismatch",
        reasonDetail: `成色不一致 (${obsCond} vs ${subjectCond})`,
      });
      continue;
    }

    // 5. E3 live alternatives kept separate from sold comps!
    if (obs.audit.evidenceTier === "E3") {
      if (obs.audit.comparablePriceJpy != null || obs.priceCurrent > 0) {
        liveAlternatives.push({
          id: obs.id,
          sourceKey: obs.sourceKey,
          titleRaw: obs.titleRaw,
          priceJpy: obs.audit.comparablePriceJpy ?? obs.priceCurrent,
          feeBasis: obs.audit.feeBasis,
          listingType:
            obs.audit.priceSemantic === "active_auction_bid"
              ? "auction"
              : "direct",
        });
      }
      continue;
    }

    // 6. Fee-basis check for sold comps (E1/E2)
    if (
      subjectFeeBasis !== "unknown" &&
      !compatibleFeeBasis(subjectFeeBasis, obs.audit.feeBasis)
    ) {
      counterEvidence.push({
        itemId: obs.id,
        sourceKey: obs.sourceKey,
        titleRaw: obs.titleRaw,
        priceJpy: obs.priceCurrent,
        reasonCode: "fee_basis_mismatch",
        reasonDetail: `运费口径不兼容 (${obs.audit.feeBasis} vs ${subjectFeeBasis})`,
      });
      continue;
    }

    const priceJpy =
      obs.audit.comparablePriceJpy ??
      (obs.audit.evidenceTier === "E2" ? obs.audit.basePriceJpy : null);
    if (priceJpy == null || priceJpy <= 0) {
      counterEvidence.push({
        itemId: obs.id,
        sourceKey: obs.sourceKey,
        titleRaw: obs.titleRaw,
        priceJpy: obs.priceCurrent,
        reasonCode: "fee_basis_mismatch",
        reasonDetail: "缺少已验证含邮可比价，不能混入 E1 分布",
      });
      continue;
    }

    // Determine event time inside 90d window
    let effectiveMs: number | null = null;
    if (obs.audit.eventTime.precision === "exact" && exactMs != null) {
      if (exactMs < cutoff90Ms) continue;
      effectiveMs = exactMs;
    } else if (obs.audit.eventTime.precision === "interval") {
      if (intervalEndMs != null && intervalEndMs < cutoff90Ms) continue;
      if (intervalStartMs == null || intervalEndMs == null) {
        counterEvidence.push({
          itemId: obs.id,
          sourceKey: obs.sourceKey,
          titleRaw: obs.titleRaw,
          priceJpy,
          reasonCode: "boundary_uncertain",
          reasonDetail: "无确切售出时间且缺少完整时间区间边界",
        });
        continue;
      }
      if (intervalStartMs < cutoff90Ms) {
        counterEvidence.push({
          itemId: obs.id,
          sourceKey: obs.sourceKey,
          titleRaw: obs.titleRaw,
          priceJpy,
          reasonCode: "boundary_uncertain",
          reasonDetail: "售出区间跨越 90 日窗口边界，精确趋势中排除",
        });
        continue;
      }
      effectiveMs = intervalEndMs;
    } else {
      continue;
    }

    const entry: FilteredComp = {
      id: obs.id,
      clusterRoot: obsClusterRoot,
      sourceKey: obs.sourceKey,
      titleRaw: obs.titleRaw,
      priceJpy,
      conditionGrade: obs.conditionGrade ?? "unknown",
      feeBasis: obs.audit.feeBasis,
      tier: obs.audit.evidenceTier,
      eventMs: effectiveMs,
      eventAt: new Date(effectiveMs).toISOString(),
    };

    if (obs.audit.evidenceTier === "E1") e1Candidates90.push(entry);
    else e2Candidates90.push(entry);
  }

  // Deduplicate physical-unit clusters (1 independent evidence per physical unit)
  const dedupByCluster = (list: FilteredComp[]): FilteredComp[] => {
    const ordered = [...list].sort(
      (a, b) => b.eventMs - a.eventMs || a.id.localeCompare(b.id),
    );
    const seen = new Set<string>();
    const kept: FilteredComp[] = [];
    for (const row of ordered) {
      if (seen.has(row.clusterRoot)) {
        excludedPhysicalDuplicateCount += 1;
        counterEvidence.push({
          itemId: row.id,
          sourceKey: row.sourceKey,
          titleRaw: row.titleRaw,
          priceJpy: row.priceJpy,
          reasonCode: "relist_or_same_physical_unit",
          reasonDetail: "同实物组已有更优证据，不重复计价",
        });
        continue;
      }
      seen.add(row.clusterRoot);
      kept.push(row);
    }
    return kept;
  };

  const e1Dedup90 = dedupByCluster(e1Candidates90);
  const e2Dedup90 = dedupByCluster(e2Candidates90);

  const e1Dedup30 = e1Dedup90.filter((r) => r.eventMs >= cutoff30Ms);
  const e2Dedup30 = e2Dedup90.filter((r) => r.eventMs >= cutoff30Ms);

  // Window selection rule (CHATGPT-PLAN §3.1):
  // Prefer 30d E1; if independent 30d E1 < 10, expand to 90d E1 and label windowUsed="90d".
  let windowUsed: "30d" | "90d" | "none" = "none";
  let chosenE1 = e1Dedup30;
  let chosenE2 = e2Dedup30;
  if (e1Dedup30.length >= 10) {
    windowUsed = "30d";
    chosenE1 = e1Dedup30;
    chosenE2 = e2Dedup30;
  } else if (e1Dedup90.length > e1Dedup30.length || e2Dedup90.length > 0) {
    windowUsed = e1Dedup90.length > 0 || e2Dedup90.length > 0 ? "90d" : "none";
    chosenE1 = e1Dedup90;
    chosenE2 = e2Dedup90;
  } else if (e1Dedup30.length > 0 || e2Dedup30.length > 0) {
    windowUsed = "30d";
  }

  const e1Summary = summarizeBucket(chosenE1);
  const e2Reference = summarizeBucket(chosenE2);

  // Flag IQR outliers in counterEvidence so bargains aren't silently hidden
  if (chosenE1.length >= 8) {
    const { outliers } = iqrClipValues(chosenE1.map((r) => r.priceJpy));
    const outlierSet = new Set(outliers);
    for (const row of chosenE1) {
      if (outlierSet.has(row.priceJpy)) {
        counterEvidence.push({
          itemId: row.id,
          sourceKey: row.sourceKey,
          titleRaw: row.titleRaw,
          priceJpy: row.priceJpy,
          reasonCode: "iqr_outlier",
          reasonDetail: "IQR 离群值（已同时保留处理前后中位数，防止漏掉真实低价机会）",
        });
      }
    }
  }

  // Condition breakdown on primary E1 samples
  const byConditionMap = new Map<string, FilteredComp[]>();
  for (const row of chosenE1) {
    const bucket = row.conditionGrade || "unknown";
    const list = byConditionMap.get(bucket) ?? [];
    list.push(row);
    byConditionMap.set(bucket, list);
  }
  const byCondition: Record<string, ComparableBucketMetrics> = {};
  for (const [cond, rows] of byConditionMap.entries()) {
    byCondition[cond] = summarizeBucket(rows);
  }

  // Japan relative discount: 1 - subjectComparablePrice / P50
  let japanRelativeDiscount: ComparableMarketValuation["japanRelativeDiscount"];
  if (subject.listingType === "auction") {
    japanRelativeDiscount = {
      discountRate: null,
      referenceP50Jpy: e1Summary.p50Jpy,
      referenceTier: e1Summary.p50Jpy != null ? "E1" : null,
      calculable: false,
      reason: "拍卖当前价非固定成交价，不计算相对折价率",
    };
  } else if (subjectComparablePriceJpy == null) {
    japanRelativeDiscount = {
      discountRate: null,
      referenceP50Jpy: e1Summary.p50Jpy,
      referenceTier: e1Summary.p50Jpy != null ? "E1" : null,
      calculable: false,
      reason: `运费口径未知或为 ${subjectFeeBasis}，不计算相对折价率`,
    };
  } else if (e1Summary.p50Jpy != null && e1Summary.p50Jpy > 0) {
    const rate =
      Math.round((1 - subjectComparablePriceJpy / e1Summary.p50Jpy) * 10000) /
      10000;
    japanRelativeDiscount = {
      discountRate: rate,
      referenceP50Jpy: e1Summary.p50Jpy,
      referenceTier: "E1",
      calculable: true,
      reason:
        e1Summary.confidenceTier === "reliable_quantiles"
          ? `基于 ${windowUsed} E1 同口径中位数（n=${e1Summary.sampleCount}）`
          : `低可信参考区间（n=${e1Summary.sampleCount}），仅作人工参考`,
    };
  } else {
    japanRelativeDiscount = {
      discountRate: null,
      referenceP50Jpy: null,
      referenceTier: null,
      calculable: false,
      reason: "E1 可比样本不足 5 件，仅列个案与缺口，不计算折价率",
    };
  }

  return {
    contractVersion: "k12-v1",
    asOf: asOf.toISOString(),
    shadowOnly: options.shadowOnly ?? marketValuationSwitchesFromEnv().shadowMode,
    windowUsed,
    subjectComparablePriceJpy,
    subjectFeeBasis,
    e1Summary,
    e2Reference,
    liveAlternatives: liveAlternatives
      .sort((a, b) => a.priceJpy - b.priceJpy)
      .slice(0, 10),
    byCondition,
    japanRelativeDiscount,
    excludedFutureLeakCount,
    excludedSelfAndRelistCount,
    excludedPhysicalDuplicateCount,
    counterEvidence,
  };
}

// ============================================================================
// K12 Part 2: Strictly-Local Cost & Resale Stress Scenario Engine
// ============================================================================

export type CostScenarioMissingFact =
  | "china_source_disabled"
  | "china_reference_price"
  | "china_evidence_stale"
  | "exchange_rate"
  | "exchange_rate_direction_mismatch"
  | "exchange_rate_stale"
  | "japan_item_price"
  | "buyer_japan_shipping"
  | "shipping_double_counted"
  | "pickup_travel_cost"
  | "international_shipping_allocation"
  | "platform_fee_rate"
  | "china_fulfillment_cost"
  | "taxes_and_reserve"
  | "target_min_contribution";

export interface BatchAllocationInput {
  /** Total packaging + international shipping cost for the whole consolidated parcel (JPY). */
  batchTotalPackagingAndIntlShippingJpy: number;
  allocationBasis: "equal" | "weight" | "volume" | "value_share";
  itemWeightOrShare: number;
  batchTotalWeightOrShare: number;
  /** Partner payment advance ratio (e.g. Wang 0.5 / Long 0.5): recorded for local ledger
   * reconciliation ONLY — NEVER alters total economic cost! */
  partnerAdvanceRatio?: number | null;
}

export interface ExchangeRateInput {
  /** Explicit pair prevents silent JPY/CNY vs CNY/JPY inversion! */
  pair: "CNY_JPY" | "JPY_CNY";
  rate: number;
  fetchedAt: Date | string;
}

export interface LocalResaleCostScenarioInput {
  chinaSourceEnabled?: boolean;
  /** E1/E2 sold vs E3 active listing simulation */
  chinaEvidenceTier?: "E1" | "E2" | "E3" | null;
  chinaReferencePriceCny?: number | null;
  chinaObservedAt?: Date | string | null;
  exchangeRate?: ExchangeRateInput | null;
  /** Platform fee rate on China resale platform (0..1, e.g. 0.05 = 5%) */
  platformFeeRate?: number | null;
  /** China domestic fulfillment / inspection / packing cost (CNY) */
  chinaFulfillmentCny?: number | null;
  /** Japan item price (JPY) */
  japanItemPriceJpy?: number | null;
  /** Whether japanItemPriceJpy ALREADY includes Japan domestic shipping */
  japanPriceIncludesShipping?: boolean;
  /** Buyer-paid Japan domestic shipping (JPY). Must be explicitly 0 if verified free, null if unknown! */
  buyerJapanShippingJpy?: number | null;
  /** Local pickup travel cost (JPY). Explicit 0 if shipped/no travel, null if local pickup with unknown travel cost! */
  pickupTravelCostJpy?: number | null;
  /** Packaging & international shipping allocation (JPY). May be supplied directly OR via batchAllocation. */
  allocatedPackagingAndIntlShippingJpy?: number | null;
  batchAllocation?: BatchAllocationInput | null;
  /** Taxes, payment fees, and return loss reserve (JPY). Explicit 0 if verified zero. */
  taxesPaymentAndReturnReserveJpy?: number | null;
  /** Optional ad-valorem rate on Japan item price (e.g. proxy fee / tariff proportional to item price). */
  adValoremItemCostRate?: number | null;
  /** Target minimum contribution (JPY) to compute max acceptable Japan item price. */
  targetMinContributionJpy?: number | null;
  /** Optional stress test overrides (defaults from CHATGPT-PLAN §3.2: -15% price, -5% FX, +20% intl shipping). */
  stressConfig?: {
    chinaPriceDropRate?: number;
    fxAdverseRate?: number;
    intlShippingUpliftRate?: number;
  };
  asOf?: Date;
  maxExchangeRateAgeMs?: number;
  maxChinaEvidenceAgeMs?: number;
}

export interface LocalResaleCostScenarioResult {
  contractVersion: "k12-cost-v1";
  /** Strictly local calculation; zero external AI egress. */
  localOnly: true;
  status: "ready" | "needs_facts" | "china_source_disabled";
  scenarioKind: "sold_backed" | "listing_simulation_only" | "unavailable";
  profitClaimAllowed: boolean;
  missingFacts: CostScenarioMissingFact[];
  reasons: string[];
  resolvedJpyPerCnyRate: number | null;
  allocatedPackagingAndIntlShippingJpy: number | null;
  economicCostUnchangedByPartnerSplit: true;
  base: {
    chinaGrossRevenueJpy: number | null;
    chinaNetProceedsJpy: number | null;
    totalJapanAndIntlCostJpy: number | null;
    conservativeContributionJpy: number | null;
    maxAcceptableJapanItemPriceJpy: number | null;
  };
  stress: {
    chinaPriceCny: number | null;
    jpyPerCnyRate: number | null;
    allocatedIntlShippingJpy: number | null;
    contributionJpy: number | null;
    passesZeroFloor: boolean | null;
  };
}

function finiteNum(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function finiteNonNegNum(value: unknown): number | null {
  const n = finiteNum(value);
  return n != null && n >= 0 ? n : null;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Normalizes an exchange rate into JPY per 1 CNY (e.g. ~20.0), while
 * guarding against pair/direction inversion and staleness!
 */
export function resolveSafeJpyPerCnyRate(
  fx: ExchangeRateInput | null | undefined,
  asOf: Date,
  maxAgeMs: number,
): {
  jpyPerCny: number | null;
  error:
    | null
    | "exchange_rate"
    | "exchange_rate_direction_mismatch"
    | "exchange_rate_stale";
  reason?: string;
} {
  if (!fx || !Number.isFinite(fx.rate) || fx.rate <= 0) {
    return {
      jpyPerCny: null,
      error: "exchange_rate",
      reason: "缺少有效汇率，进入 needs_facts",
    };
  }
  const fetchedMs =
    fx.fetchedAt instanceof Date
      ? fx.fetchedAt.getTime()
      : Date.parse(String(fx.fetchedAt));
  const asOfMs = asOf.getTime();
  if (
    !Number.isFinite(fetchedMs) ||
    fetchedMs > asOfMs + 5 * 60_000 ||
    asOfMs - fetchedMs > maxAgeMs
  ) {
    return {
      jpyPerCny: null,
      error: "exchange_rate_stale",
      reason: "汇率已过期或时间异常，进入 needs_facts",
    };
  }

  // Plausible JPY/CNY bounds: 1 CNY in [5, 50] JPY; 1 JPY in [0.02, 0.20] CNY.
  if (fx.pair === "CNY_JPY") {
    if (fx.rate < 5 || fx.rate > 50) {
      return {
        jpyPerCny: null,
        error: "exchange_rate_direction_mismatch",
        reason: `CNY_JPY 汇率数值异常 (${fx.rate})，疑似反向填成 JPY_CNY`,
      };
    }
    return { jpyPerCny: fx.rate, error: null };
  }

  // pair === "JPY_CNY" (1 JPY -> ~0.05 CNY)
  if (fx.rate < 0.02 || fx.rate > 0.2) {
    return {
      jpyPerCny: null,
      error: "exchange_rate_direction_mismatch",
      reason: `JPY_CNY 汇率数值异常 (${fx.rate})，疑似反向填成 CNY_JPY`,
    };
  }
  return { jpyPerCny: 1 / fx.rate, error: null };
}

/**
 * K12: Computes conservative contribution, max acceptable Japan item price,
 * and joint stress scenario strictly locally.
 *
 * Verified reference example (CHATGPT-PLAN §3.2):
 *   China=500 CNY, fee=5%, fulfill=20 CNY, rate=20 JPY/CNY,
 *   JP item=6,000, JP ship=750, travel=0, intl=1,200, reserve=300, target=1,500
 *   -> base contribution = 850 JPY
 *   -> max acceptable JP item price = 5,350 JPY
 *   -> stress (-15% China price, -5% FX, +20% intl ship) = -1,198.75 JPY
 */
export function evaluateLocalResaleCostScenario(
  input: LocalResaleCostScenarioInput,
): LocalResaleCostScenarioResult {
  const asOf = input.asOf ?? new Date();
  const maxFxAgeMs = input.maxExchangeRateAgeMs ?? 36 * 60 * 60_000;
  const maxChinaAgeMs = input.maxChinaEvidenceAgeMs ?? 72 * 60 * 60_000;

  const emptyBase = {
    chinaGrossRevenueJpy: null,
    chinaNetProceedsJpy: null,
    totalJapanAndIntlCostJpy: null,
    conservativeContributionJpy: null,
    maxAcceptableJapanItemPriceJpy: null,
  };
  const emptyStress = {
    chinaPriceCny: null,
    jpyPerCnyRate: null,
    allocatedIntlShippingJpy: null,
    contributionJpy: null,
    passesZeroFloor: null,
  };

  // 1. Respect China-source-disabled gate cleanly
  if (input.chinaSourceEnabled === false) {
    return {
      contractVersion: "k12-cost-v1",
      localOnly: true,
      status: "china_source_disabled",
      scenarioKind: "unavailable",
      profitClaimAllowed: false,
      missingFacts: ["china_source_disabled"],
      reasons: ["中国市场来源已关闭，仅保留日本站内比价，不宣称转售利润"],
      resolvedJpyPerCnyRate: null,
      allocatedPackagingAndIntlShippingJpy: null,
      economicCostUnchangedByPartnerSplit: true,
      base: emptyBase,
      stress: emptyStress,
    };
  }

  const missingFacts: CostScenarioMissingFact[] = [];
  const reasons: string[] = [];
  const addMissing = (f: CostScenarioMissingFact, msg: string) => {
    if (!missingFacts.includes(f)) missingFacts.push(f);
    reasons.push(msg);
  };

  // 2. China reference price & freshness
  const chinaPriceCny = finiteNum(input.chinaReferencePriceCny);
  if (chinaPriceCny == null || chinaPriceCny <= 0) {
    addMissing("china_reference_price", "缺少有效中国同版可售参考价");
  }
  if (input.chinaObservedAt != null) {
    const chinaMs =
      input.chinaObservedAt instanceof Date
        ? input.chinaObservedAt.getTime()
        : Date.parse(String(input.chinaObservedAt));
    if (
      !Number.isFinite(chinaMs) ||
      chinaMs > asOf.getTime() + 5 * 60_000 ||
      asOf.getTime() - chinaMs > maxChinaAgeMs
    ) {
      addMissing("china_evidence_stale", "中国参考价已过期或晚于评估时点");
    }
  }

  // 3. Exchange rate direction & freshness
  const fx = resolveSafeJpyPerCnyRate(input.exchangeRate, asOf, maxFxAgeMs);
  if (fx.error) {
    addMissing(fx.error, fx.reason ?? "汇率不可用");
  }

  // 4. All fee components — NEVER silently coerce null/undefined to 0!
  const platformFeeRate = finiteNonNegNum(input.platformFeeRate);
  if (platformFeeRate == null || platformFeeRate > 1) {
    addMissing("platform_fee_rate", "缺少平台费率，进入 needs_facts");
  }
  const chinaFulfillmentCny = finiteNonNegNum(input.chinaFulfillmentCny);
  if (chinaFulfillmentCny == null) {
    addMissing("china_fulfillment_cost", "缺少中国履约费用（已知为0须显式传0）");
  }
  const japanItemPriceJpy = finiteNonNegNum(input.japanItemPriceJpy);
  if (japanItemPriceJpy == null) {
    addMissing("japan_item_price", "缺少日本商品价");
  }
  const buyerJapanShippingJpy = finiteNonNegNum(input.buyerJapanShippingJpy);
  if (buyerJapanShippingJpy == null) {
    addMissing("buyer_japan_shipping", "缺少买方实付日邮（包邮须显式验证为0）");
  } else if (input.japanPriceIncludesShipping && buyerJapanShippingJpy > 0) {
    // Guard against double-counting shipping when Japan price already includes shipping!
    addMissing(
      "shipping_double_counted",
      "日本标价已含邮却重复计入买方日邮，需拆清含邮口径后再算",
    );
  }
  const pickupTravelCostJpy = finiteNonNegNum(input.pickupTravelCostJpy);
  if (pickupTravelCostJpy == null) {
    addMissing("pickup_travel_cost", "缺少取货路费（无路费须显式传0）");
  }

  // 5. Batch allocation for packaging & international shipping
  let allocatedIntlShippingJpy = finiteNonNegNum(
    input.allocatedPackagingAndIntlShippingJpy,
  );
  if (allocatedIntlShippingJpy == null && input.batchAllocation) {
    const ba = input.batchAllocation;
    if (
      Number.isFinite(ba.batchTotalPackagingAndIntlShippingJpy) &&
      ba.batchTotalPackagingAndIntlShippingJpy >= 0 &&
      Number.isFinite(ba.itemWeightOrShare) &&
      ba.itemWeightOrShare > 0 &&
      Number.isFinite(ba.batchTotalWeightOrShare) &&
      ba.batchTotalWeightOrShare >= ba.itemWeightOrShare
    ) {
      // Notice: partnerAdvanceRatio is NEVER multiplied into economic cost!
      allocatedIntlShippingJpy = round2(
        ba.batchTotalPackagingAndIntlShippingJpy *
          (ba.itemWeightOrShare / ba.batchTotalWeightOrShare),
      );
    }
  }
  if (allocatedIntlShippingJpy == null) {
    addMissing(
      "international_shipping_allocation",
      "缺少包装及国际运费分摊（已知为0须显式传0）",
    );
  }

  const taxesAndReserveJpy = finiteNonNegNum(
    input.taxesPaymentAndReturnReserveJpy,
  );
  if (taxesAndReserveJpy == null) {
    addMissing(
      "taxes_and_reserve",
      "缺少税费、支付费及退货准备（已知为0须显式传0）",
    );
  }

  const adValoremRate = finiteNonNegNum(input.adValoremItemCostRate) ?? 0;

  if (
    missingFacts.length > 0 ||
    chinaPriceCny == null ||
    fx.jpyPerCny == null ||
    platformFeeRate == null ||
    chinaFulfillmentCny == null ||
    japanItemPriceJpy == null ||
    buyerJapanShippingJpy == null ||
    pickupTravelCostJpy == null ||
    allocatedIntlShippingJpy == null ||
    taxesAndReserveJpy == null
  ) {
    return {
      contractVersion: "k12-cost-v1",
      localOnly: true,
      status: "needs_facts",
      scenarioKind: "unavailable",
      profitClaimAllowed: false,
      missingFacts,
      reasons,
      resolvedJpyPerCnyRate: fx.jpyPerCny,
      allocatedPackagingAndIntlShippingJpy: allocatedIntlShippingJpy,
      economicCostUnchangedByPartnerSplit: true,
      base: emptyBase,
      stress: emptyStress,
    };
  }

  const rate = fx.jpyPerCny;
  const chinaGrossRevenueJpy = round2(chinaPriceCny * rate);
  const chinaNetProceedsJpy = round2(
    (chinaPriceCny * (1 - platformFeeRate) - chinaFulfillmentCny) * rate,
  );
  const adValoremCostJpy = round2(japanItemPriceJpy * adValoremRate);
  const totalJapanAndIntlCostJpy = round2(
    japanItemPriceJpy +
      adValoremCostJpy +
      buyerJapanShippingJpy +
      pickupTravelCostJpy +
      allocatedIntlShippingJpy +
      taxesAndReserveJpy,
  );
  const conservativeContributionJpy = round2(
    chinaNetProceedsJpy - totalJapanAndIntlCostJpy,
  );

  // Max acceptable Japan item price (recalculates properly if adValoremRate > 0)
  const targetMin = finiteNum(input.targetMinContributionJpy);
  let maxAcceptableJapanItemPriceJpy: number | null = null;
  if (targetMin != null) {
    if (adValoremRate > 0) {
      const fixedCosts =
        buyerJapanShippingJpy +
        pickupTravelCostJpy +
        allocatedIntlShippingJpy +
        taxesAndReserveJpy;
      maxAcceptableJapanItemPriceJpy = round2(
        (chinaNetProceedsJpy - fixedCosts - targetMin) / (1 + adValoremRate),
      );
    } else {
      maxAcceptableJapanItemPriceJpy = round2(
        conservativeContributionJpy + japanItemPriceJpy - targetMin,
      );
    }
  }

  // Joint stress scenario (defaults: -15% China price, -5% FX, +20% intl shipping)
  const priceDrop = input.stressConfig?.chinaPriceDropRate ?? 0.15;
  const fxDrop = input.stressConfig?.fxAdverseRate ?? 0.05;
  const intlUplift = input.stressConfig?.intlShippingUpliftRate ?? 0.2;

  const stressChinaPriceCny = round2(chinaPriceCny * (1 - priceDrop));
  const stressRate = round2(rate * (1 - fxDrop));
  const stressIntlShippingJpy = round2(
    allocatedIntlShippingJpy * (1 + intlUplift),
  );
  const stressNetProceedsJpy =
    (stressChinaPriceCny * (1 - platformFeeRate) - chinaFulfillmentCny) *
    stressRate;
  const stressContributionJpy = round2(
    stressNetProceedsJpy -
      japanItemPriceJpy -
      adValoremCostJpy -
      buyerJapanShippingJpy -
      pickupTravelCostJpy -
      stressIntlShippingJpy -
      taxesAndReserveJpy,
  );

  const isListingSimulation = input.chinaEvidenceTier === "E3";
  const scenarioKind: LocalResaleCostScenarioResult["scenarioKind"] =
    isListingSimulation ? "listing_simulation_only" : "sold_backed";
  const profitClaimAllowed = !isListingSimulation;

  if (isListingSimulation) {
    reasons.push("中国参考价仅为在售挂价（E3），结果仅作情景试算，不得宣称转售利润");
  }
  if (stressContributionJpy < 0) {
    reasons.push(
      `联合压力情景贡献额为 ${stressContributionJpy} 日元（低于 0），建议降级处理`,
    );
  }

  return {
    contractVersion: "k12-cost-v1",
    localOnly: true,
    status: "ready",
    scenarioKind,
    profitClaimAllowed,
    missingFacts: [],
    reasons,
    resolvedJpyPerCnyRate: rate,
    allocatedPackagingAndIntlShippingJpy: allocatedIntlShippingJpy,
    economicCostUnchangedByPartnerSplit: true,
    base: {
      chinaGrossRevenueJpy,
      chinaNetProceedsJpy,
      totalJapanAndIntlCostJpy,
      conservativeContributionJpy,
      maxAcceptableJapanItemPriceJpy,
    },
    stress: {
      chinaPriceCny: stressChinaPriceCny,
      jpyPerCnyRate: stressRate,
      allocatedIntlShippingJpy: stressIntlShippingJpy,
      contributionJpy: stressContributionJpy,
      passesZeroFloor: stressContributionJpy >= 0,
    },
  };
}
