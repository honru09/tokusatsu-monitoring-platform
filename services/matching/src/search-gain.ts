// K17: Budget-Neutral Search Blind-Spot & Search Gain Experiment Engine.
//
// Core guarantees:
// 1. Candidate-only keyword discovery (abbreviations, katakana, legacy names, typos, cross-language aliases).
// 2. Strict synonym deduplication (prevents wasting slots on aliases already covered by baseline).
// 3. Strict homonym / different-object collision guard (e.g. "ゼロ", "ドライブ", "ブレイド", "W").
// 4. Strictly fixed crawl budget: NEVER increases total crawl quota; experiments replace <=5%
//    of lowest-efficiency baseline keywords 1-for-1.
// 5. Per-site throttling awareness: skips/zeros experimental allocation on throttled or paused sites.
// 6. Net new independent valid supply per 100 searches (deduped by physicalUnitGroupId) +
//    automatic experiment stop when lift <= 0 or noise/duplicate rate breaches ceiling.

import {
  lookupBilingualCatalog,
  normalizeCatalogText,
} from "@tokusatsu/product-dictionary";

export type SearchGainConfig = {
  enabled: boolean;
  shadow: boolean;
  /** Maximum fraction of established crawl budget allocated to experiment swaps (default 0.05 = 5%). */
  maxExperimentBudgetShare: number;
  minEvaluationSearches: number;
  maxFalsePositiveRate: number;
  maxDuplicateRate: number;
};

function envBool(
  env: Record<string, string | undefined>,
  key: string,
  fallback: boolean,
): boolean {
  const raw = env[key]?.trim().toLowerCase();
  if (raw === "true" || raw === "1" || raw === "on") return true;
  if (raw === "false" || raw === "0" || raw === "off") return false;
  return fallback;
}

function envNum(
  env: Record<string, string | undefined>,
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const parsed = Number(env[key]);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

export function searchGainConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): SearchGainConfig {
  return {
    enabled: envBool(env, "SEARCH_GAIN_EXPERIMENTS_ENABLED", true),
    shadow: envBool(env, "SEARCH_GAIN_EXPERIMENTS_SHADOW", true),
    maxExperimentBudgetShare: envNum(
      env,
      "SEARCH_EXPERIMENT_MAX_BUDGET_SHARE",
      0.05,
      0.01,
      0.05,
    ),
    minEvaluationSearches: Math.floor(
      envNum(env, "SEARCH_EXPERIMENT_MIN_SEARCHES", 20, 5, 500),
    ),
    maxFalsePositiveRate: envNum(
      env,
      "SEARCH_EXPERIMENT_MAX_FP_RATE",
      0.25,
      0.05,
      0.5,
    ),
    maxDuplicateRate: envNum(
      env,
      "SEARCH_EXPERIMENT_MAX_DUP_RATE",
      0.85,
      0.2,
      0.98,
    ),
  };
}

/**
 * Ambiguous bare terms that collide with unrelated products or multiple franchises
 * unless paired with a disambiguating qualifier (franchise/line/toy type).
 */
const HOMONYM_COLLISION_TERMS: Record<string, string> = {
  ゼロ: "与假面骑士零一/零诺斯/奥特曼赛罗及无关品牌重名，必须加作品限定词",
  zero: "跨作品与通用英文词重名，必须加作品或产品线限定词",
  ドライブ: "与汽车用品/硬盘驱动器重名，必须加仮面ライダー或DX/SHF限定词",
  drive: "与硬盘/车品重名，必须加限定词",
  ブレイド: "与刀刃/其他动漫游戏重名，必须加仮面ライダー或产品线限定词",
  blade: "与通用英文词重名，必须加限定词",
  アーク: "与舟/游戏/多部作品重名，必须加ウルトラマン或仮面ライダー限定词",
  w: "单字符歧义过大，必须加仮面ライダー或ダブル等限定词",
  ビルド: "与建筑/PC装机重名，必须加仮面ライダー或DX/SHF限定词",
  ゴースト: "与多部影视游戏重名，必须加仮面ライダー限定词",
  セイバー: "与 Fate Saber 等无关作品高度重名，必须加仮面ライダー限定词",
  saber: "与 Fate Saber 等无关作品高度重名，必须加限定词",
};

export type CandidateSearchTerm = {
  candidateId: string;
  term: string;
  normalizedTerm: string;
  originKind: "abbreviation" | "katakana" | "legacy_name" | "typo" | "cross_language";
  sourceProductKey?: string;
  sourceKeys?: readonly string[];
  candidateOnly: true;
  humanApproved?: boolean;
};

export type SearchCandidateFilterDecision = {
  candidate: CandidateSearchTerm;
  accepted: boolean;
  rejectionReason?:
    | "empty_or_too_short"
    | "synonym_duplicate"
    | "homonym_different_object_risk"
    | "unapproved_candidate";
  conflictWith?: string;
  detailZh?: string;
};

function canonicalSignatureForTerm(term: string): string {
  // Collapse multi-word canonical aliases before single-token lookup so
  // "S.H.Figuarts" ("s h figuarts") and "SHF" produce the exact same signature.
  const norm = normalizeCatalogText(term)
    .replace(/\bs h figuarts\b/g, "shf")
    .replace(/\bs i c\b/g, "sic")
    .replace(/\bkamen rider\b/g, "仮面ライダー")
    .replace(/\bsuper sentai\b/g, "スーパー戦隊")
    .replace(/\bmasked rider\b/g, "仮面ライダー");
  if (!norm) return "";
  const tokens = norm.split(" ").filter(Boolean);
  const canonicalTokens: string[] = [];
  for (const tok of tokens) {
    const matches = lookupBilingualCatalog(tok);
    const exact = matches.find((m) => m.exact);
    if (exact) {
      canonicalTokens.push(`${exact.entry.kind}:${exact.entry.key}`);
    } else {
      canonicalTokens.push(tok);
    }
  }
  return [...new Set(canonicalTokens)].sort().join("+");
}

export function detectHomonymConflict(term: string): {
  ambiguous: boolean;
  reason?: string;
} {
  const norm = normalizeCatalogText(term);
  if (!norm) return { ambiguous: true, reason: "空关键词" };
  const tokens = norm.split(" ").filter(Boolean);
  if (tokens.length === 1) {
    const single = tokens[0]!;
    if (HOMONYM_COLLISION_TERMS[single]) {
      return { ambiguous: true, reason: HOMONYM_COLLISION_TERMS[single] };
    }
    if (single.length <= 1) {
      return { ambiguous: true, reason: "单字关键词歧义过高" };
    }
  }
  return { ambiguous: false };
}

export function filterSearchTermCandidates(params: {
  candidates: readonly CandidateSearchTerm[];
  existingBaselineKeywords: readonly string[];
  requireHumanApproval?: boolean;
}): {
  accepted: SearchCandidateFilterDecision[];
  rejected: SearchCandidateFilterDecision[];
} {
  const baselineSignatures = new Map<string, string>();
  for (const kw of params.existingBaselineKeywords) {
    const sig = canonicalSignatureForTerm(kw);
    if (sig) baselineSignatures.set(sig, kw);
  }
  const seenCandidateSigs = new Map<string, string>();
  const accepted: SearchCandidateFilterDecision[] = [];
  const rejected: SearchCandidateFilterDecision[] = [];

  for (const candidate of params.candidates) {
    const norm = normalizeCatalogText(candidate.term);
    if (!norm || norm.length < 2) {
      rejected.push({
        candidate,
        accepted: false,
        rejectionReason: "empty_or_too_short",
        detailZh: "候选词为空或长度不足",
      });
      continue;
    }

    const homonym = detectHomonymConflict(candidate.term);
    if (homonym.ambiguous) {
      rejected.push({
        candidate,
        accepted: false,
        rejectionReason: "homonym_different_object_risk",
        detailZh: homonym.reason,
      });
      continue;
    }

    const sig = canonicalSignatureForTerm(candidate.term);
    if (baselineSignatures.has(sig)) {
      rejected.push({
        candidate,
        accepted: false,
        rejectionReason: "synonym_duplicate",
        conflictWith: baselineSignatures.get(sig),
        detailZh: `与既有监控词「${baselineSignatures.get(sig)}」同义重复`,
      });
      continue;
    }
    if (seenCandidateSigs.has(sig)) {
      rejected.push({
        candidate,
        accepted: false,
        rejectionReason: "synonym_duplicate",
        conflictWith: seenCandidateSigs.get(sig),
        detailZh: `与同批候选词「${seenCandidateSigs.get(sig)}」同义重复`,
      });
      continue;
    }

    if (params.requireHumanApproval && !candidate.humanApproved) {
      rejected.push({
        candidate,
        accepted: false,
        rejectionReason: "unapproved_candidate",
        detailZh: "候选词尚未通过人工审核，仅保留候选态",
      });
      continue;
    }

    seenCandidateSigs.set(sig, candidate.term);
    accepted.push({ candidate, accepted: true });
  }

  return { accepted, rejected };
}

export type BaselineKeywordSlot = {
  keywordId: string;
  keyword: string;
  sourceKeys: readonly string[];
  /** Net new independent valid supply per 100 searches (used to pick lowest-efficiency slots for swap). */
  historicalNetValidPer100: number;
};

export type SiteThrottleStatus = {
  sourceKey: string;
  throttled: boolean;
  paused?: boolean;
  crawlDelayMs?: number;
  reason?: string;
};

export type BudgetNeutralExperimentPlan = {
  baselineTotalQuota: number;
  totalPlannedQuota: number;
  netQuotaIncrease: 0;
  maxExperimentSlots: number;
  allocatedExperimentSlots: number;
  shadowOnly: boolean;
  swaps: Array<{
    replacedBaselineKeywordId: string;
    replacedBaselineKeyword: string;
    experimentCandidateId: string;
    experimentTerm: string;
    allowedSourceKeys: string[];
    skippedThrottledSites: string[];
  }>;
  skippedSites: Array<{ sourceKey: string; reason: string }>;
  rejectedCandidates: SearchCandidateFilterDecision[];
};

/**
 * Plans search experiments STRICTLY within the established crawl budget:
 * - Never increases total query slots (`totalPlannedQuota === baselineTotalQuota`, `netQuotaIncrease === 0`).
 * - Experiment share capped at <=5% (`floor(baselineTotalQuota * 0.05)`, or 0 if budget < 20 unless >=1 slot explicitly enabled? Strict <=5%: floor(N * 0.05)).
 * - Respects per-site throttling/pause (never routes experiment queries to throttled/paused sites).
 */
export function planBudgetNeutralSearchExperiments(params: {
  baselineSlots: readonly BaselineKeywordSlot[];
  candidates: readonly CandidateSearchTerm[];
  siteThrottleStatuses: readonly SiteThrottleStatus[];
  requireHumanApproval?: boolean;
  config?: SearchGainConfig;
}): BudgetNeutralExperimentPlan {
  const cfg = params.config ?? searchGainConfigFromEnv();
  const baselineTotalQuota = params.baselineSlots.length;
  const skippedSites: Array<{ sourceKey: string; reason: string }> = [];
  const blockedSites = new Set<string>();
  for (const site of params.siteThrottleStatuses) {
    if (site.paused || site.throttled || (site.crawlDelayMs ?? 0) >= 15_000) {
      blockedSites.add(site.sourceKey);
      skippedSites.push({
        sourceKey: site.sourceKey,
        reason:
          site.reason ??
          (site.paused
            ? "source_paused"
            : site.throttled
              ? "source_throttled"
              : "high_crawl_delay"),
      });
    }
  }

  const filtered = filterSearchTermCandidates({
    candidates: params.candidates,
    existingBaselineKeywords: params.baselineSlots.map((s) => s.keyword),
    requireHumanApproval: params.requireHumanApproval ?? true,
  });

  // Strict <= 5% ceiling of established crawl budget
  const maxExperimentSlots = cfg.enabled
    ? Math.floor(baselineTotalQuota * cfg.maxExperimentBudgetShare)
    : 0;

  // Replace lowest-efficiency baseline keywords 1-for-1
  const lowestEfficiencyBaseline = [...params.baselineSlots].sort(
    (a, b) => a.historicalNetValidPer100 - b.historicalNetValidPer100,
  );

  const swaps: BudgetNeutralExperimentPlan["swaps"] = [];
  let baselineCursor = 0;

  for (const decision of filtered.accepted) {
    if (swaps.length >= maxExperimentSlots) break;
    while (baselineCursor < lowestEfficiencyBaseline.length) {
      const slot = lowestEfficiencyBaseline[baselineCursor]!;
      baselineCursor += 1;
      const requestedSources =
        decision.candidate.sourceKeys && decision.candidate.sourceKeys.length > 0
          ? [...decision.candidate.sourceKeys]
          : [...slot.sourceKeys];
      const allowedSourceKeys = requestedSources.filter(
        (key) => !blockedSites.has(key),
      );
      const skippedThrottledSites = requestedSources.filter((key) =>
        blockedSites.has(key),
      );
      if (allowedSourceKeys.length === 0) {
        // Every target site for this slot is throttled/paused -> skip without adding load
        continue;
      }
      swaps.push({
        replacedBaselineKeywordId: slot.keywordId,
        replacedBaselineKeyword: slot.keyword,
        experimentCandidateId: decision.candidate.candidateId,
        experimentTerm: decision.candidate.term,
        allowedSourceKeys,
        skippedThrottledSites,
      });
      break;
    }
  }

  return {
    baselineTotalQuota,
    totalPlannedQuota: baselineTotalQuota, // 1-for-1 swap: zero net crawl quota increase
    netQuotaIncrease: 0,
    maxExperimentSlots,
    allocatedExperimentSlots: swaps.length,
    shadowOnly: cfg.shadow,
    swaps,
    skippedSites,
    rejectedCandidates: filtered.rejected,
  };
}

export type SearchObservedHit = {
  itemId: string;
  physicalUnitGroupId?: string;
  isValidTokusatsuItem: boolean;
  alreadyDiscoveredByBaseline: boolean;
};

export type SearchExperimentEvalInput = {
  experimentId: string;
  experimentTerm: string;
  replacedBaselineKeyword: string;
  experimentSearchesExecuted: number;
  experimentHits: readonly SearchObservedHit[];
  baselineSearchesExecuted: number;
  baselineHits: readonly SearchObservedHit[];
  config?: SearchGainConfig;
};

export type SearchExperimentEvalResult = {
  experimentId: string;
  experimentTerm: string;
  replacedBaselineKeyword: string;
  experimentSearchesExecuted: number;
  baselineSearchesExecuted: number;
  experimentNetNewIndependentValid: number;
  experimentNetNewPer100Searches: number;
  baselineIndependentValid: number;
  baselineValidPer100Searches: number;
  liftPer100Searches: number;
  duplicateRate: number;
  falsePositiveRate: number;
  status: "collecting" | "positive_lift_keep" | "auto_stopped";
  autoStopped: boolean;
  restoreBaselineSlot: boolean;
  stopReasons: string[];
};

/**
 * Evaluates net new independent valid supply per 100 searches and automatically
 * stops the experiment if lift <= 0 or noise/duplicate rate breaches ceiling.
 */
export function evaluateSearchExperimentGain(
  input: SearchExperimentEvalInput,
): SearchExperimentEvalResult {
  const cfg = input.config ?? searchGainConfigFromEnv();
  const expSearches = Math.max(0, Math.floor(input.experimentSearchesExecuted));
  const baseSearches = Math.max(0, Math.floor(input.baselineSearchesExecuted));

  const seenExpUnits = new Set<string>();
  let expTotalHits = 0;
  let expDupHits = 0;
  let expFalsePositives = 0;
  let expNetNewIndependentValid = 0;

  for (const hit of input.experimentHits) {
    expTotalHits += 1;
    const unitKey = hit.physicalUnitGroupId || hit.itemId;
    if (!hit.isValidTokusatsuItem) {
      expFalsePositives += 1;
      continue;
    }
    if (hit.alreadyDiscoveredByBaseline || seenExpUnits.has(unitKey)) {
      expDupHits += 1;
      continue;
    }
    seenExpUnits.add(unitKey);
    expNetNewIndependentValid += 1;
  }

  const seenBaseUnits = new Set<string>();
  for (const hit of input.baselineHits) {
    if (!hit.isValidTokusatsuItem) continue;
    seenBaseUnits.add(hit.physicalUnitGroupId || hit.itemId);
  }
  const baselineIndependentValid = seenBaseUnits.size;

  const experimentNetNewPer100Searches =
    expSearches > 0
      ? Number(((expNetNewIndependentValid / expSearches) * 100).toFixed(2))
      : 0;
  const baselineValidPer100Searches =
    baseSearches > 0
      ? Number(((baselineIndependentValid / baseSearches) * 100).toFixed(2))
      : 0;
  const liftPer100Searches = Number(
    (experimentNetNewPer100Searches - baselineValidPer100Searches).toFixed(2),
  );
  const duplicateRate =
    expTotalHits > 0 ? Number((expDupHits / expTotalHits).toFixed(4)) : 0;
  const falsePositiveRate =
    expTotalHits > 0
      ? Number((expFalsePositives / expTotalHits).toFixed(4))
      : 0;

  const stopReasons: string[] = [];
  let status: SearchExperimentEvalResult["status"] = "collecting";

  if (expSearches >= cfg.minEvaluationSearches) {
    if (liftPer100Searches <= 0) {
      stopReasons.push(
        `每百次搜索净新增独立有效货源无提升 (实验 ${experimentNetNewPer100Searches} vs 基线 ${baselineValidPer100Searches}, 净差 ${liftPer100Searches})`,
      );
    }
    if (falsePositiveRate > cfg.maxFalsePositiveRate) {
      stopReasons.push(
        `误命中率 ${(falsePositiveRate * 100).toFixed(1)}% 超过阈值 ${(cfg.maxFalsePositiveRate * 100).toFixed(1)}%`,
      );
    }
    if (duplicateRate > cfg.maxDuplicateRate) {
      stopReasons.push(
        `重复率 ${(duplicateRate * 100).toFixed(1)}% 超过阈值 ${(cfg.maxDuplicateRate * 100).toFixed(1)}%`,
      );
    }
    status = stopReasons.length > 0 ? "auto_stopped" : "positive_lift_keep";
  }

  return {
    experimentId: input.experimentId,
    experimentTerm: input.experimentTerm,
    replacedBaselineKeyword: input.replacedBaselineKeyword,
    experimentSearchesExecuted: expSearches,
    baselineSearchesExecuted: baseSearches,
    experimentNetNewIndependentValid: expNetNewIndependentValid,
    experimentNetNewPer100Searches,
    baselineIndependentValid,
    baselineValidPer100Searches,
    liftPer100Searches,
    duplicateRate,
    falsePositiveRate,
    status,
    autoStopped: status === "auto_stopped",
    restoreBaselineSlot: status === "auto_stopped",
    stopReasons,
  };
}
