// K17 shared runtime contract for apps/api (mirrors packages/product-dictionary
// accessory-evidence.ts and services/matching search-gain.ts without adding
// extra workspace dependencies to apps/api/package.json).

export type K17EditionLineKey =
  | "dx"
  | "csm"
  | "csg"
  | "shf_standard"
  | "shf_shinkocchou"
  | "sic"
  | "memorial"
  | "super_best"
  | "first_edition"
  | "reissue_edition"
  | "unknown";

export type K17AccessoryEvidenceListing = {
  listingId: string;
  physicalUnitGroupId?: string;
  productKey: string;
  editionLine?: K17EditionLineKey;
  titleRaw: string;
  descriptionRaw?: string | null;
  hasMainBody?: boolean | null;
  mentionedIncludedParts: readonly string[];
  mentionedMissingParts: readonly string[];
  mentionedOptionalParts?: readonly string[];
};

export type K17CandidateAccessoryRelation = {
  candidateId: string;
  productKey: string;
  editionLine: K17EditionLineKey;
  partCanonicalName: string;
  relationKind:
    | "usually_included_candidate"
    | "optional_part_candidate"
    | "commonly_missing_candidate";
  mentionCount: number;
  missingMentionCount: number;
  totalIndependentListings: number;
  mentionRatio: number;
  candidateOnly: true;
  verificationStatus: "candidate" | "approved" | "rejected";
  epistemicNote: string;
  reviewedBy?: string;
  reviewedAt?: string;
  reviewReason?: string;
};

export type K17AccessoryCompatibilityCheck = {
  sourceProductKey: string;
  sourceEditionLine: K17EditionLineKey;
  targetProductKey: string;
  targetEditionLine: K17EditionLineKey;
  partName: string;
  compatible: boolean;
  candidateOnly: true;
  verificationStatus: "candidate" | "blocked_incompatible";
  reason:
    | "same_product_and_edition_candidate"
    | "different_product_incompatible"
    | "edition_incompatible"
    | "edition_unknown_requires_human_check";
  warningZh?: string;
};

export type K17MissingPartGuardResult = {
  listingId: string;
  allowRecommendAsComplete: boolean;
  allowRecommendComplementaryPart: boolean;
  unmentionedPartsCount: number;
  unmentionedDoesNotProveMissing: true;
  blockReasons: string[];
};

export type K17CandidateSearchTerm = {
  candidateId: string;
  term: string;
  normalizedTerm: string;
  originKind: "abbreviation" | "katakana" | "legacy_name" | "typo" | "cross_language";
  sourceProductKey?: string;
  sourceKeys?: readonly string[];
  candidateOnly: true;
  humanApproved?: boolean;
};

export type K17SearchCandidateFilterDecision = {
  candidate: K17CandidateSearchTerm;
  accepted: boolean;
  rejectionReason?:
    | "empty_or_too_short"
    | "synonym_duplicate"
    | "homonym_different_object_risk"
    | "unapproved_candidate";
  conflictWith?: string;
  detailZh?: string;
};

export type K17BaselineKeywordSlot = {
  keywordId: string;
  keyword: string;
  sourceKeys: readonly string[];
  historicalNetValidPer100: number;
};

export type K17SiteThrottleStatus = {
  sourceKey: string;
  throttled: boolean;
  paused?: boolean;
  crawlDelayMs?: number;
  reason?: string;
};

export type K17SearchObservedHit = {
  itemId: string;
  physicalUnitGroupId?: string;
  isValidTokusatsuItem: boolean;
  alreadyDiscoveredByBaseline: boolean;
};

export type K17SearchExperimentEvalInput = {
  experimentId: string;
  experimentTerm: string;
  replacedBaselineKeyword: string;
  experimentSearchesExecuted: number;
  experimentHits: readonly K17SearchObservedHit[];
  baselineSearchesExecuted: number;
  baselineHits: readonly K17SearchObservedHit[];
};

export type K17SearchExperimentEvalResult = {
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

export function k17AccessoryEvidenceConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
) {
  return {
    enabled: envBool(env, "ACCESSORY_EVIDENCE_ENABLED", true),
    shadow: envBool(env, "ACCESSORY_EVIDENCE_SHADOW", true),
    minListingsForUsuallyIncluded: 3,
    usuallyIncludedRatioThreshold: 0.6,
    commonlyMissingRatioThreshold: 0.25,
  };
}

export function k17SearchGainConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
) {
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

function normalizeTerm(value: string): string {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase("ja-JP")
    .replace(/[\s\u3000_・･\/|【】「」『』()（）\[\]［］]+/g, " ")
    .replace(/[^\p{L}\p{N}\s-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const INCOMPATIBLE_EDITIONS: ReadonlyArray<
  readonly [K17EditionLineKey, K17EditionLineKey]
> = [
  ["dx", "csm"],
  ["dx", "csg"],
  ["dx", "memorial"],
  ["csm", "super_best"],
  ["csm", "memorial"],
  ["shf_standard", "shf_shinkocchou"],
  ["shf_standard", "sic"],
  ["shf_shinkocchou", "sic"],
  ["first_edition", "reissue_edition"],
];

const SYNONYM_CANONICAL_MAP: Record<string, string> = {
  仮面ライダー: "fr:kamen_rider",
  假面骑士: "fr:kamen_rider",
  "kamen rider": "fr:kamen_rider",
  ウルトラマン: "fr:ultraman",
  奥特曼: "fr:ultraman",
  shf: "ed:shf_standard",
  "s.h.figuarts": "ed:shf_standard",
  "s h figuarts": "ed:shf_standard",
  フィギュアーツ: "ed:shf_standard",
  真骨彫: "ed:shf_shinkocchou",
  真骨彫製法: "ed:shf_shinkocchou",
  真骨雕: "ed:shf_shinkocchou",
  csm: "ed:csm",
  dx: "ed:dx",
  変身ベルト: "ty:dx_belt",
  变身腰带: "ty:dx_belt",
};

const HOMONYM_TERMS: Record<string, string> = {
  ゼロ: "与假面骑士零一/零诺斯/奥特曼赛罗及无关品牌重名，必须加作品限定词",
  zero: "跨作品与通用英文词重名，必须加限定词",
  ドライブ: "与汽车用品/硬盘驱动器重名，必须加仮面ライダー或DX/SHF限定词",
  drive: "与硬盘/车品重名，必须加限定词",
  ブレイド: "与刀刃/其他动漫游戏重名，必须加仮面ライダー限定词",
  blade: "与通用英文词重名，必须加限定词",
  アーク: "与多部作品重名，必须加ウルトラマン或仮面ライダー限定词",
  w: "单字符歧义过大，必须加仮面ライダー限定词",
  ビルド: "与建筑/装机重名，必须加仮面ライダー限定词",
  ゴースト: "与多部影视游戏重名，必须加仮面ライダー限定词",
  セイバー: "与 Fate Saber 高度重名，必须加仮面ライダー限定词",
  saber: "与 Fate Saber 高度重名，必须加限定词",
};

function canonicalSearchSignature(term: string): string {
  const norm = normalizeTerm(term)
    .replace(/\bs h figuarts\b/g, "shf")
    .replace(/\bs i c\b/g, "sic")
    .replace(/\bkamen rider\b/g, "仮面ライダー")
    .replace(/\bsuper sentai\b/g, "スーパー戦隊")
    .replace(/\bmasked rider\b/g, "仮面ライダー");
  if (!norm) return "";
  const tokens = norm.split(" ").filter(Boolean);
  const mapped = tokens.map((tok) => SYNONYM_CANONICAL_MAP[tok] ?? tok);
  return [...new Set(mapped)].sort().join("+");
}

function detectEditionLineFromText(text: string): K17EditionLineKey {
  const norm = normalizeTerm(text);
  if (!norm) return "unknown";
  if (/\bcsm\b|complete selection modification/.test(norm)) return "csm";
  if (/\bcsg\b|complete style gigantic/.test(norm)) return "csg";
  if (/真骨彫|真骨雕|shinkocchou/.test(norm)) return "shf_shinkocchou";
  if (/\bshf\b|s h figuarts|フィギュアーツ/.test(norm)) return "shf_standard";
  if (/\bsic\b|s i c/.test(norm)) return "sic";
  if (/memorial|メモリアル/.test(norm)) return "memorial";
  if (/super best|スーパーベスト/.test(norm)) return "super_best";
  if (/再版|再販|reissue/.test(norm)) return "reissue_edition";
  if (/初版|初回/.test(norm)) return "first_edition";
  if (/\bdx\b/.test(norm)) return "dx";
  return "unknown";
}

export function k17ExtractAccessoryCandidates(
  listings: readonly K17AccessoryEvidenceListing[],
  config = k17AccessoryEvidenceConfigFromEnv(),
): K17CandidateAccessoryRelation[] {
  if (!config.enabled || listings.length === 0) return [];
  const groups = new Map<
    string,
    {
      productKey: string;
      editionLine: K17EditionLineKey;
      units: Map<string, K17AccessoryEvidenceListing>;
    }
  >();
  for (const listing of listings) {
    const editionLine =
      listing.editionLine && listing.editionLine !== "unknown"
        ? listing.editionLine
        : detectEditionLineFromText(
            `${listing.titleRaw} ${listing.descriptionRaw ?? ""}`,
          );
    const key = `${listing.productKey}::${editionLine}`;
    let group = groups.get(key);
    if (!group) {
      group = { productKey: listing.productKey, editionLine, units: new Map() };
      groups.set(key, group);
    }
    const unitId = listing.physicalUnitGroupId || listing.listingId;
    if (!group.units.has(unitId)) {
      group.units.set(unitId, { ...listing, editionLine });
    }
  }

  const out: K17CandidateAccessoryRelation[] = [];
  for (const group of groups.values()) {
    const total = group.units.size;
    if (total === 0) continue;
    const stats = new Map<
      string,
      { displayName: string; included: number; missing: number; optional: number }
    >();
    for (const unit of group.units.values()) {
      for (const raw of new Set(unit.mentionedIncludedParts)) {
        const norm = normalizeTerm(raw);
        if (!norm) continue;
        const entry = stats.get(norm) ?? {
          displayName: raw.trim(),
          included: 0,
          missing: 0,
          optional: 0,
        };
        entry.included += 1;
        stats.set(norm, entry);
      }
      for (const raw of new Set(unit.mentionedMissingParts)) {
        const norm = normalizeTerm(raw);
        if (!norm) continue;
        const entry = stats.get(norm) ?? {
          displayName: raw.trim(),
          included: 0,
          missing: 0,
          optional: 0,
        };
        entry.missing += 1;
        stats.set(norm, entry);
      }
      for (const raw of new Set(unit.mentionedOptionalParts ?? [])) {
        const norm = normalizeTerm(raw);
        if (!norm) continue;
        const entry = stats.get(norm) ?? {
          displayName: raw.trim(),
          included: 0,
          missing: 0,
          optional: 0,
        };
        entry.optional += 1;
        stats.set(norm, entry);
      }
    }
    for (const [normPart, stat] of stats.entries()) {
      const incRatio = Number((stat.included / total).toFixed(4));
      const missRatio = Number((stat.missing / total).toFixed(4));
      if (
        stat.missing > 0 &&
        missRatio >= config.commonlyMissingRatioThreshold
      ) {
        out.push({
          candidateId: `acc:${group.productKey}:${group.editionLine}:${normPart}:missing`,
          productKey: group.productKey,
          editionLine: group.editionLine,
          partCanonicalName: stat.displayName,
          relationKind: "commonly_missing_candidate",
          mentionCount: stat.included,
          missingMentionCount: stat.missing,
          totalIndependentListings: total,
          mentionRatio: missRatio,
          candidateOnly: true,
          verificationStatus: "candidate",
          epistemicNote:
            "候选常缺件关系：仅反映公开商品描述频次，未经人工/厂商核实前不作官方标配断言。",
        });
      }
      if (
        total >= config.minListingsForUsuallyIncluded &&
        incRatio >= config.usuallyIncludedRatioThreshold
      ) {
        out.push({
          candidateId: `acc:${group.productKey}:${group.editionLine}:${normPart}:usually_included`,
          productKey: group.productKey,
          editionLine: group.editionLine,
          partCanonicalName: stat.displayName,
          relationKind: "usually_included_candidate",
          mentionCount: stat.included,
          missingMentionCount: stat.missing,
          totalIndependentListings: total,
          mentionRatio: incRatio,
          candidateOnly: true,
          verificationStatus: "candidate",
          epistemicNote:
            "候选通常包含关系：需人工核实后方可引用，不可直接宣称官方标准配置。",
        });
      } else if (stat.optional > 0 || stat.included > 0) {
        out.push({
          candidateId: `acc:${group.productKey}:${group.editionLine}:${normPart}:optional`,
          productKey: group.productKey,
          editionLine: group.editionLine,
          partCanonicalName: stat.displayName,
          relationKind: "optional_part_candidate",
          mentionCount: stat.included + stat.optional,
          missingMentionCount: stat.missing,
          totalIndependentListings: total,
          mentionRatio: Number(((stat.included + stat.optional) / total).toFixed(4)),
          candidateOnly: true,
          verificationStatus: "candidate",
          epistemicNote:
            "候选可选件关系：需人工复核确认归属版本，禁止自动声明跨版本通用。",
        });
      }
    }
  }
  return out.sort((a, b) => b.mentionRatio - a.mentionRatio);
}

export function k17CheckAccessoryCompatibility(input: {
  sourceProductKey: string;
  sourceEditionLine: K17EditionLineKey;
  targetProductKey: string;
  targetEditionLine: K17EditionLineKey;
  partName: string;
}): K17AccessoryCompatibilityCheck {
  if (input.sourceProductKey !== input.targetProductKey) {
    return {
      ...input,
      compatible: false,
      candidateOnly: true,
      verificationStatus: "blocked_incompatible",
      reason: "different_product_incompatible",
      warningZh: "不同商品型号，禁止推荐配件互补",
    };
  }
  const incompatible = INCOMPATIBLE_EDITIONS.some(
    ([a, b]) =>
      (a === input.sourceEditionLine && b === input.targetEditionLine) ||
      (a === input.targetEditionLine && b === input.sourceEditionLine),
  );
  if (incompatible) {
    return {
      ...input,
      compatible: false,
      candidateOnly: true,
      verificationStatus: "blocked_incompatible",
      reason: "edition_incompatible",
      warningZh: `版本不兼容 (${input.sourceEditionLine} vs ${input.targetEditionLine})，禁止推荐配件替换`,
    };
  }
  if (
    input.sourceEditionLine === "unknown" ||
    input.targetEditionLine === "unknown"
  ) {
    return {
      ...input,
      compatible: false,
      candidateOnly: true,
      verificationStatus: "blocked_incompatible",
      reason: "edition_unknown_requires_human_check",
      warningZh: "未知版本，未经人工核实禁止声称配件兼容",
    };
  }
  return {
    ...input,
    compatible: true,
    candidateOnly: true,
    verificationStatus: "candidate",
    reason: "same_product_and_edition_candidate",
  };
}

export function k17GuardMissingPartRecommendation(input: {
  listing: K17AccessoryEvidenceListing;
  knownCandidates: readonly K17CandidateAccessoryRelation[];
  proposedComplementaryPart?: {
    partName: string;
    donorProductKey: string;
    donorEditionLine: K17EditionLineKey;
    humanApprovedRelation?: boolean;
  };
}): K17MissingPartGuardResult {
  const blockReasons: string[] = [];
  const l = input.listing;
  if (l.hasMainBody === false) blockReasons.push("missing_main_body_or_box_only");
  if (l.mentionedMissingParts.length > 0) {
    blockReasons.push(`explicit_missing_parts:${l.mentionedMissingParts.join(",")}`);
  }
  const editionLine = l.editionLine ?? "unknown";
  const includedNorm = new Set(l.mentionedIncludedParts.map(normalizeTerm));
  const missingNorm = new Set(l.mentionedMissingParts.map(normalizeTerm));
  const unmentionedPartsCount = input.knownCandidates.filter(
    (c) =>
      c.productKey === l.productKey &&
      c.editionLine === editionLine &&
      c.relationKind === "usually_included_candidate" &&
      !includedNorm.has(normalizeTerm(c.partCanonicalName)) &&
      !missingNorm.has(normalizeTerm(c.partCanonicalName)),
  ).length;

  let allowRecommendComplementaryPart = Boolean(input.proposedComplementaryPart);
  if (input.proposedComplementaryPart) {
    const compat = k17CheckAccessoryCompatibility({
      sourceProductKey: input.proposedComplementaryPart.donorProductKey,
      sourceEditionLine: input.proposedComplementaryPart.donorEditionLine,
      targetProductKey: l.productKey,
      targetEditionLine: editionLine,
      partName: input.proposedComplementaryPart.partName,
    });
    if (!compat.compatible) {
      allowRecommendComplementaryPart = false;
      blockReasons.push(`complementary_${compat.reason}`);
    }
    if (!input.proposedComplementaryPart.humanApprovedRelation) {
      allowRecommendComplementaryPart = false;
      blockReasons.push("complementary_relation_unapproved_candidate_only");
    }
  }
  return {
    listingId: l.listingId,
    allowRecommendAsComplete:
      l.hasMainBody !== false && l.mentionedMissingParts.length === 0,
    allowRecommendComplementaryPart,
    unmentionedPartsCount,
    unmentionedDoesNotProveMissing: true,
    blockReasons,
  };
}

export function k17ReviewAccessoryCandidate(
  candidate: K17CandidateAccessoryRelation,
  decision: {
    status: "approved" | "rejected";
    accountId: string;
    reason?: string;
    now?: Date;
  },
): K17CandidateAccessoryRelation {
  return {
    ...candidate,
    verificationStatus: decision.status,
    reviewedBy: decision.accountId,
    reviewedAt: (decision.now ?? new Date()).toISOString(),
    ...(decision.reason ? { reviewReason: decision.reason } : {}),
  };
}

export function k17PlanBudgetNeutralSearchExperiments(params: {
  baselineSlots: readonly K17BaselineKeywordSlot[];
  candidates: readonly K17CandidateSearchTerm[];
  siteThrottleStatuses: readonly K17SiteThrottleStatus[];
  requireHumanApproval?: boolean;
  config?: ReturnType<typeof k17SearchGainConfigFromEnv>;
}) {
  const cfg = params.config ?? k17SearchGainConfigFromEnv();
  const baselineTotalQuota = params.baselineSlots.length;
  const blockedSites = new Set<string>();
  const skippedSites: Array<{ sourceKey: string; reason: string }> = [];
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

  const baselineSigs = new Map<string, string>();
  for (const s of params.baselineSlots) {
    const sig = canonicalSearchSignature(s.keyword);
    if (sig) baselineSigs.set(sig, s.keyword);
  }
  const seenSigs = new Map<string, string>();
  const accepted: K17SearchCandidateFilterDecision[] = [];
  const rejected: K17SearchCandidateFilterDecision[] = [];

  for (const candidate of params.candidates) {
    const norm = normalizeTerm(candidate.term);
    if (!norm || norm.length < 2) {
      rejected.push({
        candidate,
        accepted: false,
        rejectionReason: "empty_or_too_short",
      });
      continue;
    }
    const tokens = norm.split(" ").filter(Boolean);
    if (tokens.length === 1 && HOMONYM_TERMS[tokens[0]!]) {
      rejected.push({
        candidate,
        accepted: false,
        rejectionReason: "homonym_different_object_risk",
        detailZh: HOMONYM_TERMS[tokens[0]!],
      });
      continue;
    }
    const sig = canonicalSearchSignature(candidate.term);
    if (baselineSigs.has(sig) || seenSigs.has(sig)) {
      rejected.push({
        candidate,
        accepted: false,
        rejectionReason: "synonym_duplicate",
        conflictWith: baselineSigs.get(sig) ?? seenSigs.get(sig),
      });
      continue;
    }
    if ((params.requireHumanApproval ?? true) && !candidate.humanApproved) {
      rejected.push({
        candidate,
        accepted: false,
        rejectionReason: "unapproved_candidate",
      });
      continue;
    }
    seenSigs.set(sig, candidate.term);
    accepted.push({ candidate, accepted: true });
  }

  const maxExperimentSlots = cfg.enabled
    ? Math.floor(baselineTotalQuota * cfg.maxExperimentBudgetShare)
    : 0;
  const lowestFirst = [...params.baselineSlots].sort(
    (a, b) => a.historicalNetValidPer100 - b.historicalNetValidPer100,
  );
  const swaps: Array<{
    replacedBaselineKeywordId: string;
    replacedBaselineKeyword: string;
    experimentCandidateId: string;
    experimentTerm: string;
    allowedSourceKeys: string[];
    skippedThrottledSites: string[];
  }> = [];
  let cursor = 0;

  for (const dec of accepted) {
    if (swaps.length >= maxExperimentSlots) break;
    while (cursor < lowestFirst.length) {
      const slot = lowestFirst[cursor]!;
      cursor += 1;
      const requested =
        dec.candidate.sourceKeys && dec.candidate.sourceKeys.length > 0
          ? [...dec.candidate.sourceKeys]
          : [...slot.sourceKeys];
      const allowedSourceKeys = requested.filter((k) => !blockedSites.has(k));
      const skippedThrottledSites = requested.filter((k) => blockedSites.has(k));
      if (allowedSourceKeys.length === 0) continue;
      swaps.push({
        replacedBaselineKeywordId: slot.keywordId,
        replacedBaselineKeyword: slot.keyword,
        experimentCandidateId: dec.candidate.candidateId,
        experimentTerm: dec.candidate.term,
        allowedSourceKeys,
        skippedThrottledSites,
      });
      break;
    }
  }

  return {
    baselineTotalQuota,
    totalPlannedQuota: baselineTotalQuota,
    netQuotaIncrease: 0 as const,
    maxExperimentSlots,
    allocatedExperimentSlots: swaps.length,
    shadowOnly: cfg.shadow,
    swaps,
    skippedSites,
    rejectedCandidates: rejected,
  };
}

export function k17EvaluateSearchExperimentGain(
  input: K17SearchExperimentEvalInput,
  cfg = k17SearchGainConfigFromEnv(),
): K17SearchExperimentEvalResult {
  const expSearches = Math.max(0, Math.floor(input.experimentSearchesExecuted));
  const baseSearches = Math.max(0, Math.floor(input.baselineSearchesExecuted));
  const seenExpUnits = new Set<string>();
  let totalHits = 0;
  let dupHits = 0;
  let fpHits = 0;
  let netNewValid = 0;
  for (const hit of input.experimentHits) {
    totalHits += 1;
    const unit = hit.physicalUnitGroupId || hit.itemId;
    if (!hit.isValidTokusatsuItem) {
      fpHits += 1;
      continue;
    }
    if (hit.alreadyDiscoveredByBaseline || seenExpUnits.has(unit)) {
      dupHits += 1;
      continue;
    }
    seenExpUnits.add(unit);
    netNewValid += 1;
  }
  const seenBase = new Set<string>();
  for (const hit of input.baselineHits) {
    if (hit.isValidTokusatsuItem) seenBase.add(hit.physicalUnitGroupId || hit.itemId);
  }
  const expPer100 =
    expSearches > 0 ? Number(((netNewValid / expSearches) * 100).toFixed(2)) : 0;
  const basePer100 =
    baseSearches > 0
      ? Number(((seenBase.size / baseSearches) * 100).toFixed(2))
      : 0;
  const lift = Number((expPer100 - basePer100).toFixed(2));
  const duplicateRate =
    totalHits > 0 ? Number((dupHits / totalHits).toFixed(4)) : 0;
  const falsePositiveRate =
    totalHits > 0 ? Number((fpHits / totalHits).toFixed(4)) : 0;

  const stopReasons: string[] = [];
  let status: K17SearchExperimentEvalResult["status"] = "collecting";
  if (expSearches >= cfg.minEvaluationSearches) {
    if (lift <= 0) {
      stopReasons.push(`每百次搜索净新增无提升 (${expPer100} vs ${basePer100})`);
    }
    if (falsePositiveRate > cfg.maxFalsePositiveRate) {
      stopReasons.push(`误命中率超限 (${(falsePositiveRate * 100).toFixed(1)}%)`);
    }
    if (duplicateRate > cfg.maxDuplicateRate) {
      stopReasons.push(`重复率超限 (${(duplicateRate * 100).toFixed(1)}%)`);
    }
    status = stopReasons.length > 0 ? "auto_stopped" : "positive_lift_keep";
  }

  return {
    experimentId: input.experimentId,
    experimentTerm: input.experimentTerm,
    replacedBaselineKeyword: input.replacedBaselineKeyword,
    experimentSearchesExecuted: expSearches,
    baselineSearchesExecuted: baseSearches,
    experimentNetNewIndependentValid: netNewValid,
    experimentNetNewPer100Searches: expPer100,
    baselineIndependentValid: seenBase.size,
    baselineValidPer100Searches: basePer100,
    liftPer100Searches: lift,
    duplicateRate,
    falsePositiveRate,
    status,
    autoStopped: status === "auto_stopped",
    restoreBaselineSlot: status === "auto_stopped",
    stopReasons,
  };
}
