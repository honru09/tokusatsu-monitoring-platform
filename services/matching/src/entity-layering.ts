import { normalizeCatalogText } from "@tokusatsu/product-dictionary";
import {
  hasSalientOverlap,
  normalizeProductName,
  scoreProductMatch,
  trigramCosine,
  weightedTokenSimilarity,
  type MatchableProduct,
} from "./index.js";

export type EntityRelationKind =
  | "same_listing_update"
  | "same_product_edition"
  | "same_physical_unit_link"
  | "set_contains_component";

export type PhysicalUnitLinkKind = "relist" | "cross_platform_same_unit";

export type PhysicalUnitLinkStatus = "active" | "revoked";

export type EntityLayeringConfig = {
  enabled: boolean;
  /** K10 default: shadow mode first; never physically delete original Items. */
  shadowMode: boolean;
  relistWindowDays: number;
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

export function entityLayeringConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): EntityLayeringConfig {
  const rawDays = Number(env.ENTITY_LAYERING_RELIST_WINDOW_DAYS ?? 45);
  return {
    enabled: parseBoolEnv(env, "ENTITY_LAYERING_ENABLED", true),
    shadowMode: parseBoolEnv(env, "ENTITY_LAYERING_SHADOW", true),
    relistWindowDays:
      Number.isFinite(rawDays) && rawDays > 0 ? Math.floor(rawDays) : 45,
  };
}

export interface LayerableListing {
  id: string;
  sourceKey: string;
  sourceItemId: string;
  productId?: string | null;
  titleRaw: string;
  normalizedName?: string | null;
  descriptionRaw?: string | null;
  sellerId?: string | null;
  sellerName?: string | null;
  sellerType?: "individual" | "store" | "unknown" | null;
  priceCurrent: number;
  shippingFee?: number | null;
  conditionGrade?: string | null;
  status?: string | null;
  franchiseKey?: string | null;
  seriesKey?: string | null;
  manufacturerKey?: string | null;
  toyTypeKey?: string | null;
  productLine?: string | null;
  releaseEdition?: string | null;
  saleStructure?: "single" | "set_lot" | "select_one" | "unknown" | null;
  mainBodyStatus?:
    | "present"
    | "missing"
    | "packaging_or_parts_only"
    | "unknown"
    | null;
  functionalityStatus?: string | null;
  quantityEst?: number | null;
  imageUrls?: readonly string[];
  imageHashes?: readonly string[];
  imageKind?: "seller_photo" | "promo_stock" | "unknown" | null;
  uniqueSerialOrDefectToken?: string | null;
  detectedAt?: Date | string | null;
  listedAt?: Date | string | null;
  lastSeenAt?: Date | string | null;
  endedAt?: Date | string | null;
  physicalUnitLinks?: readonly PhysicalUnitLinkRecord[];
}

export interface PhysicalUnitLinkRecord {
  linkId: string;
  groupId: string;
  primaryItemId: string;
  linkedItemId: string;
  linkKind: PhysicalUnitLinkKind;
  status: PhysicalUnitLinkStatus;
  reversible: true;
  shadowOnly: boolean;
  confidence: number;
  evidence: string[];
  createdAt: string;
  createdBy: string;
  revokedAt?: string | null;
  revokedBy?: string | null;
  revokeReason?: string | null;
}

export interface VersionConflictDetail {
  leftId: string;
  rightId: string;
  kind:
    | "product_line_conflict"
    | "release_edition_conflict"
    | "sale_structure_conflict"
    | "completeness_conflict"
    | "franchise_conflict"
    | "series_conflict";
  reason: string;
}

export interface NeighborCandidate {
  id: string;
  score: number;
  relation: EntityRelationKind;
  decision: "auto_match" | "review" | "reject";
  reasons: string[];
  conflicts: VersionConflictDetail[];
}

export interface PhysicalUnitEvaluation {
  relation: EntityRelationKind;
  sameProductAllowed: boolean;
  samePhysicalUnit: boolean;
  linkKind: PhysicalUnitLinkKind | null;
  decision:
    | "same_listing_update"
    | "link_physical_unit"
    | "separate_physical_units"
    | "set_contains_component"
    | "reject_version_conflict";
  confidence: number;
  reasons: string[];
  reversible: boolean;
  shadowRecommended: boolean;
}

const PROMO_OR_STOCK_IMAGE_RE =
  /(?:p-bandai\.jp|bandai\.co\.jp|tamashiiweb\.com|tamashii\.jp|suruga-ya\.jp\/database|m\.media-amazon\.com|images-na\.ssl-images-amazon\.com|official[_-]?img|promo|catalog|stock[_-]?photo|manufacturer|sample[_-]?image|no[-_]?image|placeholder)/i;

const LINE_PATTERNS: readonly [string, RegExp][] = [
  ["csm", /(?:\bCSM\b|COMPLETE\s+SELECTION\s+MODIFICATION|コンプリート\s*セレクション)/iu],
  ["csg", /(?:\bCSG\b|COMPLETE\s+STYLE\s+GIGANTIC)/iu],
  ["shf_shinkocchou", /(?:真骨[彫雕](?:製法)?|SHINKOCCHOU)/iu],
  ["shf_standard", /(?:S\.?\s*H\.?\s*Figuarts|S\.?\s*H\.?\s*フィギュアーツ|\bSHF\b)/iu],
  ["sic", /(?:^|[^\p{L}\p{N}])(?:S\.?\s*I\.?\s*C\.?|SIC極魂)(?=$|[^\p{L}\p{N}])/iu],
  ["memorial", /(?:MEMORIAL\s*EDITION|メモリアル\s*エディション|メモリアル版)/iu],
  ["super_best", /(?:SUPER\s*BEST|スーパーベスト)/iu],
  ["dx", /(?:^|[^A-Za-z0-9])(?:DX|デラックス)(?=$|[^A-Za-z0-9])/iu],
];

const FIRST_EDITION_RE = /(?:初版|初回(?:生産|限定|版)|当時物)/iu;
const REISSUE_RE = /(?:再販|再版|再贩|二次生産|復刻|リバイバル|ver\.?\s*20th)/iu;
const SET_LOT_RE = /(?:まとめ売り|セット(?:売り|販売)?|大量|コンプ(?:リート)?|\d+\s*(?:点|個|体|本|箱)\s*セット)/iu;
const BOX_OR_PARTS_ONLY_RE =
  /(?:空箱|空き箱|(?:外箱|化粧箱|元箱|箱)(?:のみ|だけ)(?!\s*(?:に)?\s*(?:傷|キズ|スレ|汚れ|破損|痛み|凹み|ダメージ))|本体(?:なし|無し|欠品)|パーツのみ|部品のみ|説明書のみ)/iu;

function inferProductLine(item: Pick<LayerableListing, "productLine" | "titleRaw">): string | null {
  if (item.productLine && item.productLine !== "unknown") {
    return item.productLine.toLowerCase();
  }
  const title = item.titleRaw.normalize("NFKC");
  for (const [line, pattern] of LINE_PATTERNS) {
    if (pattern.test(title)) return line;
  }
  return null;
}

function inferReleaseEdition(
  item: Pick<LayerableListing, "releaseEdition" | "titleRaw">,
): "first" | "reissue" | null {
  if (item.releaseEdition === "first" || item.releaseEdition === "reissue") {
    return item.releaseEdition;
  }
  const title = item.titleRaw.normalize("NFKC");
  const first = FIRST_EDITION_RE.test(title);
  const reissue = REISSUE_RE.test(title);
  if (first && !reissue) return "first";
  if (reissue && !first) return "reissue";
  return null;
}

function inferSaleStructure(
  item: Pick<LayerableListing, "saleStructure" | "titleRaw" | "quantityEst">,
): "single" | "set_lot" | "select_one" | "unknown" {
  if (item.saleStructure && item.saleStructure !== "unknown") {
    return item.saleStructure;
  }
  if (item.quantityEst != null && item.quantityEst >= 2) return "set_lot";
  if (SET_LOT_RE.test(item.titleRaw.normalize("NFKC"))) return "set_lot";
  if (item.quantityEst === 1) return "single";
  return "unknown";
}

function inferMainBodyStatus(
  item: Pick<LayerableListing, "mainBodyStatus" | "titleRaw" | "descriptionRaw">,
): "present" | "missing" | "packaging_or_parts_only" | "unknown" {
  if (item.mainBodyStatus && item.mainBodyStatus !== "unknown") {
    return item.mainBodyStatus;
  }
  const text = `${item.titleRaw}\n${item.descriptionRaw ?? ""}`.normalize("NFKC");
  if (BOX_OR_PARTS_ONLY_RE.test(text)) return "packaging_or_parts_only";
  return "unknown";
}

export function isPromoOrStockImageUrl(url: string): boolean {
  return PROMO_OR_STOCK_IMAGE_RE.test(url.trim());
}

/**
 * Checks hard pairwise conflicts that prevent two listings from sharing a
 * canonical Product edition or physical unit.
 */
export function detectPairwiseVersionConflicts(
  left: LayerableListing,
  right: LayerableListing,
): VersionConflictDetail[] {
  const conflicts: VersionConflictDetail[] = [];

  if (
    left.franchiseKey &&
    right.franchiseKey &&
    left.franchiseKey !== right.franchiseKey
  ) {
    conflicts.push({
      leftId: left.id,
      rightId: right.id,
      kind: "franchise_conflict",
      reason: `作品大类冲突 (${left.franchiseKey} vs ${right.franchiseKey})`,
    });
  }

  if (left.seriesKey && right.seriesKey && left.seriesKey !== right.seriesKey) {
    conflicts.push({
      leftId: left.id,
      rightId: right.id,
      kind: "series_conflict",
      reason: `作品系列冲突 (${left.seriesKey} vs ${right.seriesKey})`,
    });
  }

  const leftLine = inferProductLine(left);
  const rightLine = inferProductLine(right);
  if (leftLine && rightLine && leftLine !== rightLine) {
    conflicts.push({
      leftId: left.id,
      rightId: right.id,
      kind: "product_line_conflict",
      reason: `产品线/版本冲突 (${leftLine} vs ${rightLine})`,
    });
  }

  const leftEdition = inferReleaseEdition(left);
  const rightEdition = inferReleaseEdition(right);
  if (leftEdition && rightEdition && leftEdition !== rightEdition) {
    conflicts.push({
      leftId: left.id,
      rightId: right.id,
      kind: "release_edition_conflict",
      reason: `版次冲突 (${leftEdition} vs ${rightEdition})`,
    });
  }

  const leftSale = inferSaleStructure(left);
  const rightSale = inferSaleStructure(right);
  if (
    (leftSale === "set_lot" && rightSale === "single") ||
    (leftSale === "single" && rightSale === "set_lot") ||
    (leftSale === "select_one" && rightSale === "set_lot") ||
    (leftSale === "set_lot" && rightSale === "select_one")
  ) {
    conflicts.push({
      leftId: left.id,
      rightId: right.id,
      kind: "sale_structure_conflict",
      reason: `套装与单件不可混并 (${leftSale} vs ${rightSale})`,
    });
  }

  const leftBody = inferMainBodyStatus(left);
  const rightBody = inferMainBodyStatus(right);
  const leftIncomplete =
    leftBody === "missing" || leftBody === "packaging_or_parts_only";
  const rightIncomplete =
    rightBody === "missing" || rightBody === "packaging_or_parts_only";
  if (leftIncomplete !== rightIncomplete) {
    conflicts.push({
      leftId: left.id,
      rightId: right.id,
      kind: "completeness_conflict",
      reason: `空箱/缺本体与完整品不可混并 (${leftBody} vs ${rightBody})`,
    });
  }

  return conflicts;
}

/**
 * Checks an entire candidate cluster (e.g., A-B-C where A~B and B~C are
 * pairwise similar because B lacks an explicit version tag, while A and C
 * conflict on DX vs CSM or 初版 vs 再版 or SHF vs 真骨彫).
 * Prevents transitive chain pollution!
 */
export function detectVersionConflictChain(
  members: readonly LayerableListing[],
): {
  hasConflict: boolean;
  conflicts: VersionConflictDetail[];
  safeToMergeCluster: boolean;
} {
  const conflicts: VersionConflictDetail[] = [];
  for (let i = 0; i < members.length; i += 1) {
    for (let j = i + 1; j < members.length; j += 1) {
      const pairConflicts = detectPairwiseVersionConflicts(
        members[i]!,
        members[j]!,
      );
      conflicts.push(...pairConflicts);
    }
  }
  return {
    hasConflict: conflicts.length > 0,
    conflicts,
    safeToMergeCluster: conflicts.length === 0,
  };
}

function toMatchable(item: LayerableListing): MatchableProduct {
  return {
    normalizedName: item.normalizedName ?? normalizeProductName(item.titleRaw),
    franchiseKey: item.franchiseKey,
    seriesKey: item.seriesKey,
    manufacturerKey: item.manufacturerKey,
    toyTypeKey: item.toyTypeKey,
    productLine: inferProductLine(item),
  };
}

/**
 * Recalls top product neighbors using existing trigram + salient overlap,
 * respecting previously rejected neighbors and separating set-contains-single
 * relationships and hard version conflicts.
 */
export function recallProductNeighbors(
  query: LayerableListing,
  candidates: readonly LayerableListing[],
  options: {
    rejectedNeighborIds?: ReadonlySet<string>;
    maxCandidates?: number;
  } = {},
): NeighborCandidate[] {
  const rejected = options.rejectedNeighborIds ?? new Set<string>();
  const maxCandidates = Math.max(1, Math.min(options.maxCandidates ?? 8, 20));
  const queryMatchable = toMatchable(query);
  const results: NeighborCandidate[] = [];

  for (const candidate of candidates) {
    if (candidate.id === query.id) continue;
    if (rejected.has(candidate.id)) continue;
    if (candidate.productId && rejected.has(candidate.productId)) continue;

    if (
      candidate.sourceKey === query.sourceKey &&
      candidate.sourceItemId === query.sourceItemId
    ) {
      results.push({
        id: candidate.id,
        score: 1,
        relation: "same_listing_update",
        decision: "auto_match",
        reasons: ["同一来源原生ID，按同listing更新处理"],
        conflicts: [],
      });
      continue;
    }

    const candidateMatchable = toMatchable(candidate);
    if (!hasSalientOverlap(queryMatchable, candidateMatchable)) continue;

    const baseScore = scoreProductMatch(queryMatchable, candidateMatchable);
    const conflicts = detectPairwiseVersionConflicts(query, candidate);
    const saleConflict = conflicts.some(
      (c) => c.kind === "sale_structure_conflict",
    );
    const nonSaleConflicts = conflicts.filter(
      (c) => c.kind !== "sale_structure_conflict",
    );

    if (saleConflict && nonSaleConflicts.length === 0 && baseScore.score >= 0.45) {
      results.push({
        id: candidate.id,
        score: baseScore.score,
        relation: "set_contains_component",
        decision: "review",
        reasons: [
          "检测到套装与单件重叠，仅建立包含关系，不归并至单件标准价",
          ...baseScore.evidence,
        ],
        conflicts,
      });
      continue;
    }

    if (conflicts.length > 0) {
      results.push({
        id: candidate.id,
        score: Math.min(baseScore.score * 0.35, 0.49),
        relation: "same_product_edition",
        decision: "reject",
        reasons: conflicts.map((c) => c.reason),
        conflicts,
      });
      continue;
    }

    if (baseScore.score < 0.35) continue;

    results.push({
      id: candidate.id,
      score: baseScore.score,
      relation: "same_product_edition",
      decision:
        baseScore.decision === "auto_match"
          ? "auto_match"
          : baseScore.decision === "review"
            ? "review"
            : "reject",
      reasons: baseScore.evidence,
      conflicts: [],
    });
  }

  return results
    .sort((left, right) => right.score - left.score)
    .slice(0, maxCandidates);
}

function toTimestampMs(value: Date | string | null | undefined): number | null {
  if (value == null) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function normalizedConditionBucket(value: string | null | undefined): string {
  if (!value || value === "unknown") return "unknown";
  return value.toLowerCase();
}

function priceRatioDiff(a: number, b: number): number {
  const maxVal = Math.max(a, b);
  if (maxVal <= 0) return a === b ? 0 : 1;
  return Math.abs(a - b) / maxVal;
}

function nonStockSharedImageEvidence(
  left: LayerableListing,
  right: LayerableListing,
): {
  sharedSellerPhotoHash: boolean;
  sharedOnlyPromoOrStock: boolean;
} {
  const leftUrls = left.imageUrls ?? [];
  const rightUrls = right.imageUrls ?? [];
  const leftPromo =
    left.imageKind === "promo_stock" ||
    (leftUrls.length > 0 && leftUrls.every(isPromoOrStockImageUrl));
  const rightPromo =
    right.imageKind === "promo_stock" ||
    (rightUrls.length > 0 && rightUrls.every(isPromoOrStockImageUrl));

  const leftHashes = new Set(
    (left.imageHashes ?? []).map((h) => h.trim()).filter(Boolean),
  );
  const rightHashes = new Set(
    (right.imageHashes ?? []).map((h) => h.trim()).filter(Boolean),
  );
  const hasHashMatch = [...leftHashes].some((h) => rightHashes.has(h));

  const leftNonPromoUrls = new Set(
    leftUrls.filter((u) => !isPromoOrStockImageUrl(u)),
  );
  const rightNonPromoUrls = new Set(
    rightUrls.filter((u) => !isPromoOrStockImageUrl(u)),
  );
  const hasNonPromoUrlMatch = [...leftNonPromoUrls].some((u) =>
    rightNonPromoUrls.has(u),
  );
  const hasAnyUrlMatch = leftUrls.some((u) => rightUrls.includes(u));

  if (leftPromo || rightPromo) {
    return {
      sharedSellerPhotoHash: false,
      sharedOnlyPromoOrStock: hasHashMatch || hasAnyUrlMatch,
    };
  }

  return {
    sharedSellerPhotoHash: hasHashMatch || hasNonPromoUrlMatch,
    sharedOnlyPromoOrStock: false,
  };
}

/**
 * Evaluates the exact relationship between two listings across the four-layer
 * model:
 * 1. same_listing_update (same sourceKey + sourceItemId)
 * 2. set_contains_component (set vs single — never merged for pricing)
 * 3. same_product_edition (same model/edition, distinct physical units!)
 * 4. same_physical_unit_link (relist or reversible cross-platform same item)
 */
export function evaluatePhysicalUnitLink(
  left: LayerableListing,
  right: LayerableListing,
  config: EntityLayeringConfig = entityLayeringConfigFromEnv(),
): PhysicalUnitEvaluation {
  // 1. Same source native ID -> same listing update
  if (
    left.sourceKey === right.sourceKey &&
    left.sourceItemId === right.sourceItemId
  ) {
    return {
      relation: "same_listing_update",
      sameProductAllowed: true,
      samePhysicalUnit: true,
      linkKind: null,
      decision: "same_listing_update",
      confidence: 1,
      reasons: ["相同来源原生ID，属于同一listing更新"],
      reversible: false,
      shadowRecommended: false,
    };
  }

  // 2. Check version / edition / set / completeness conflicts
  const conflicts = detectPairwiseVersionConflicts(left, right);
  const saleConflict = conflicts.some(
    (c) => c.kind === "sale_structure_conflict",
  );
  const nonSaleConflicts = conflicts.filter(
    (c) => c.kind !== "sale_structure_conflict",
  );

  if (saleConflict && nonSaleConflicts.length === 0) {
    return {
      relation: "set_contains_component",
      sameProductAllowed: false,
      samePhysicalUnit: false,
      linkKind: null,
      decision: "set_contains_component",
      confidence: 0.9,
      reasons: ["套装与单件采用包含关系，绝不把套装连到单件标准价或同一实物"],
      reversible: true,
      shadowRecommended: true,
    };
  }

  if (conflicts.length > 0) {
    return {
      relation: "same_product_edition",
      sameProductAllowed: false,
      samePhysicalUnit: false,
      linkKind: null,
      decision: "reject_version_conflict",
      confidence: 0,
      reasons: conflicts.map((c) => c.reason),
      reversible: false,
      shadowRecommended: false,
    };
  }

  const leftMatch = toMatchable(left);
  const rightMatch = toMatchable(right);
  const titleTrigram = trigramCosine(
    leftMatch.normalizedName,
    rightMatch.normalizedName,
  );
  const tokenSim = weightedTokenSimilarity(
    leftMatch.normalizedName,
    rightMatch.normalizedName,
  );
  const productScore = scoreProductMatch(leftMatch, rightMatch);
  const sameProductAllowed =
    (left.productId != null && left.productId === right.productId) ||
    (hasSalientOverlap(leftMatch, rightMatch) && productScore.score >= 0.7);

  // 3. Same product, different condition/state -> NEVER same physical unit!
  const leftCond = normalizedConditionBucket(left.conditionGrade);
  const rightCond = normalizedConditionBucket(right.conditionGrade);
  if (leftCond !== "unknown" && rightCond !== "unknown" && leftCond !== rightCond) {
    return {
      relation: "same_product_edition",
      sameProductAllowed,
      samePhysicalUnit: false,
      linkKind: null,
      decision: "separate_physical_units",
      confidence: productScore.score,
      reasons: [
        `同品不同状态/成色 (${leftCond} vs ${rightCond})，允许同款并存但不归并同一实物`,
      ],
      reversible: false,
      shadowRecommended: false,
    };
  }

  if (
    left.functionalityStatus &&
    right.functionalityStatus &&
    left.functionalityStatus !== "unknown" &&
    right.functionalityStatus !== "unknown" &&
    left.functionalityStatus !== right.functionalityStatus
  ) {
    return {
      relation: "same_product_edition",
      sameProductAllowed,
      samePhysicalUnit: false,
      linkKind: null,
      decision: "separate_physical_units",
      confidence: productScore.score,
      reasons: [
        `同品不同功能状态 (${left.functionalityStatus} vs ${right.functionalityStatus})，保留独立实物`,
      ],
      reversible: false,
      shadowRecommended: false,
    };
  }

  const imageCheck = nonStockSharedImageEvidence(left, right);
  const sameSeller =
    left.sourceKey === right.sourceKey &&
    ((Boolean(left.sellerId) && left.sellerId === right.sellerId) ||
      (Boolean(left.sellerName) &&
        left.sellerName === right.sellerName &&
        !/卖家$|出品者$|投稿者$/.test(left.sellerName ?? "")));

  // 4. Relist check (same platform + same individual seller + compatible timing/title)
  const relistWindowMs = config.relistWindowDays * 86_400_000;
  const leftTime =
    toTimestampMs(left.listedAt) ??
    toTimestampMs(left.detectedAt) ??
    toTimestampMs(left.lastSeenAt);
  const rightTime =
    toTimestampMs(right.listedAt) ??
    toTimestampMs(right.detectedAt) ??
    toTimestampMs(right.lastSeenAt);
  const withinRelistWindow =
    leftTime != null &&
    rightTime != null &&
    Math.abs(leftTime - rightTime) <= relistWindowMs;
  const oneEndedOrWithdrawn =
    ["ended", "sold"].includes(left.status ?? "") ||
    ["ended", "sold"].includes(right.status ?? "");
  const isStoreListing =
    left.sellerType === "store" || right.sellerType === "store";

  const sameUniqueToken =
    Boolean(left.uniqueSerialOrDefectToken?.trim()) &&
    normalizeCatalogText(left.uniqueSerialOrDefectToken ?? "") ===
      normalizeCatalogText(right.uniqueSerialOrDefectToken ?? "");

  const descSim =
    left.descriptionRaw &&
    right.descriptionRaw &&
    left.descriptionRaw.trim().length >= 30 &&
    right.descriptionRaw.trim().length >= 30
      ? trigramCosine(left.descriptionRaw, right.descriptionRaw)
      : 0;

  if (
    sameSeller &&
    !isStoreListing &&
    sameProductAllowed &&
    (titleTrigram >= 0.85 || tokenSim >= 0.8) &&
    withinRelistWindow &&
    (oneEndedOrWithdrawn ||
      imageCheck.sharedSellerPhotoHash ||
      sameUniqueToken ||
      descSim >= 0.88)
  ) {
    const reasons = ["同一平台同一非店铺卖家在重挂窗口内重复上架"];
    if (oneEndedOrWithdrawn) reasons.push("前一条记录已结束/下架后重挂");
    if (imageCheck.sharedSellerPhotoHash) reasons.push("实拍图哈希一致");
    if (sameUniqueToken) reasons.push("瑕疵/编号特征一致");
    if (descSim >= 0.88) reasons.push("卖家个性化描述高度一致");
    return {
      relation: "same_physical_unit_link",
      sameProductAllowed: true,
      samePhysicalUnit: true,
      linkKind: "relist",
      decision: "link_physical_unit",
      confidence: Math.min(0.96, 0.82 + (imageCheck.sharedSellerPhotoHash ? 0.1 : 0) + (oneEndedOrWithdrawn ? 0.04 : 0)),
      reasons,
      reversible: true,
      shadowRecommended: config.shadowMode,
    };
  }

  // 5. Same promo/stock image ONLY -> NEVER enough to prove same physical unit
  if (imageCheck.sharedOnlyPromoOrStock && !sameUniqueToken) {
    return {
      relation: "same_product_edition",
      sameProductAllowed,
      samePhysicalUnit: false,
      linkKind: null,
      decision: "separate_physical_units",
      confidence: productScore.score,
      reasons: ["仅宣传图/官图相同不足以证明同一实物，保留独立实物记录"],
      reversible: false,
      shadowRecommended: false,
    };
  }

  // 6. Cross-platform same physical unit (requires strong physical identity evidence,
  // NOT just identical title or store stock template!)
  const crossPlatform = left.sourceKey !== right.sourceKey;
  const priceClose = priceRatioDiff(left.priceCurrent, right.priceCurrent) <= 0.25;
  if (
    crossPlatform &&
    sameProductAllowed &&
    !isStoreListing &&
    (imageCheck.sharedSellerPhotoHash || sameUniqueToken) &&
    (priceClose || descSim >= 0.82)
  ) {
    const reasons = ["跨平台疑似同一实物（可撤销关联）"];
    if (imageCheck.sharedSellerPhotoHash)
      reasons.push("非官图实拍照片一致");
    if (sameUniqueToken) reasons.push("唯一编号/特定瑕疵一致");
    if (descSim >= 0.82) reasons.push("跨平台描述文本高度一致");
    if (priceClose) reasons.push("跨平台标价区间一致");
    return {
      relation: "same_physical_unit_link",
      sameProductAllowed: true,
      samePhysicalUnit: true,
      linkKind: "cross_platform_same_unit",
      decision: "link_physical_unit",
      confidence: Math.min(
        0.95,
        0.78 +
          (imageCheck.sharedSellerPhotoHash ? 0.1 : 0) +
          (sameUniqueToken ? 0.08 : 0) +
          (descSim >= 0.82 ? 0.05 : 0),
      ),
      reasons,
      reversible: true,
      shadowRecommended: config.shadowMode,
    };
  }

  // 7. Same title multiple items (different sellers, store inventory, or lacking
  // unique physical proof) -> keep as independent physical units of same Product!
  return {
    relation: "same_product_edition",
    sameProductAllowed,
    samePhysicalUnit: false,
    linkKind: null,
    decision: "separate_physical_units",
    confidence: productScore.score,
    reasons: [
      isStoreListing
        ? "店铺多件库存或同标题多件，属于同款不同实物"
        : "同标题/同描述模板不足以证明同一实物，优先保留独立实物记录",
    ],
    reversible: false,
    shadowRecommended: false,
  };
}

export interface DeduplicatedPhysicalUnitsResult<T extends { id: string }> {
  independentUnits: T[];
  excludedDuplicates: Array<{
    item: T;
    keptRepresentativeId: string;
    groupId: string;
    linkKind: PhysicalUnitLinkKind;
    reason: string;
  }>;
  excludedSelfAndRelists: Array<{
    item: T;
    reason: string;
  }>;
  clusterCount: number;
}

/**
 * Deduplicates listings at the physical-unit layer for pricing & alert counts:
 * - Same Product can have many distinct physical units (all kept!).
 * - Same physical unit (active, non-revoked relist or cross-platform link) is
 *   counted ONCE, never double-counted.
 * - Shadow links are ignored for hard exclusion unless `includeShadowLinks` is
 *   explicitly requested (e.g., for shadow A/B comparison).
 * - When `excludeSubjectItemId` is provided, excludes the subject item AND all
 *   active relists / cross-platform duplicates in its physical-unit cluster!
 */
export function deduplicatePhysicalUnitsForPricing<
  T extends {
    id: string;
    sourceKey?: string | null;
    sourceItemId?: string | null;
    shippingFee?: number | null;
    evidenceTier?: "E1" | "E2" | "E3" | "E4" | null;
    lastSeenAt?: Date | string | null;
    detectedAt?: Date | string | null;
  },
>(
  items: readonly T[],
  links: readonly PhysicalUnitLinkRecord[],
  options: {
    excludeSubjectItemId?: string | null;
    includeShadowLinks?: boolean;
  } = {},
): DeduplicatedPhysicalUnitsResult<T> {
  const includeShadow = options.includeShadowLinks === true;
  const activeLinks = links.filter(
    (link) =>
      link.status === "active" && (includeShadow || !link.shadowOnly),
  );

  // Build union-find over active physical-unit links
  const parent = new Map<string, string>();
  const linkMetaByPair = new Map<string, PhysicalUnitLinkRecord>();
  const find = (id: string): string => {
    let cur = id;
    while (parent.has(cur) && parent.get(cur) !== cur) {
      cur = parent.get(cur)!;
    }
    let walk = id;
    while (parent.has(walk) && parent.get(walk) !== cur) {
      const next = parent.get(walk)!;
      parent.set(walk, cur);
      walk = next;
    }
    return cur;
  };
  const union = (a: string, b: string) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };

  for (const item of items) parent.set(item.id, item.id);
  for (const link of activeLinks) {
    if (!parent.has(link.primaryItemId)) parent.set(link.primaryItemId, link.primaryItemId);
    if (!parent.has(link.linkedItemId)) parent.set(link.linkedItemId, link.linkedItemId);
    union(link.primaryItemId, link.linkedItemId);
    linkMetaByPair.set(`${link.primaryItemId}::${link.linkedItemId}`, link);
    linkMetaByPair.set(`${link.linkedItemId}::${link.primaryItemId}`, link);
  }

  const subjectId = options.excludeSubjectItemId ?? null;
  const subjectRoot = subjectId && parent.has(subjectId) ? find(subjectId) : null;

  const excludedSelfAndRelists: Array<{ item: T; reason: string }> = [];
  const clusters = new Map<string, T[]>();

  for (const item of items) {
    if (subjectId && item.id === subjectId) {
      excludedSelfAndRelists.push({ item, reason: "self_excluded" });
      continue;
    }
    const root = find(item.id);
    if (subjectRoot && root === subjectRoot) {
      excludedSelfAndRelists.push({
        item,
        reason: "subject_relist_or_same_physical_unit_excluded",
      });
      continue;
    }
    const list = clusters.get(root) ?? [];
    list.push(item);
    clusters.set(root, list);
  }

  const tierRank = (tier: string | null | undefined): number => {
    if (tier === "E1") return 0;
    if (tier === "E2") return 1;
    if (tier === "E3") return 2;
    return 3;
  };

  const independentUnits: T[] = [];
  const excludedDuplicates: DeduplicatedPhysicalUnitsResult<T>["excludedDuplicates"] =
    [];

  for (const [root, group] of clusters.entries()) {
    const ordered = [...group].sort((a, b) => {
      const tierDiff = tierRank(a.evidenceTier) - tierRank(b.evidenceTier);
      if (tierDiff !== 0) return tierDiff;
      const aKnownShip = a.shippingFee != null ? 0 : 1;
      const bKnownShip = b.shippingFee != null ? 0 : 1;
      if (aKnownShip !== bKnownShip) return aKnownShip - bKnownShip;
      const aTime = toTimestampMs(a.lastSeenAt) ?? toTimestampMs(a.detectedAt) ?? 0;
      const bTime = toTimestampMs(b.lastSeenAt) ?? toTimestampMs(b.detectedAt) ?? 0;
      if (bTime !== aTime) return bTime - aTime;
      return a.id.localeCompare(b.id);
    });

    const representative = ordered[0]!;
    independentUnits.push(representative);
    for (const duplicate of ordered.slice(1)) {
      const directLink =
        linkMetaByPair.get(`${representative.id}::${duplicate.id}`) ??
        activeLinks.find(
          (link) =>
            find(link.primaryItemId) === root &&
            (link.primaryItemId === duplicate.id ||
              link.linkedItemId === duplicate.id),
        );
      excludedDuplicates.push({
        item: duplicate,
        keptRepresentativeId: representative.id,
        groupId: directLink?.groupId ?? root,
        linkKind: directLink?.linkKind ?? "cross_platform_same_unit",
        reason:
          directLink?.linkKind === "relist"
            ? "同一实物重挂去重，只计一份价格样本"
            : "跨平台同一实物去重，只计一份价格样本",
      });
    }
  }

  return {
    independentUnits,
    excludedDuplicates,
    excludedSelfAndRelists,
    clusterCount: independentUnits.length,
  };
}
