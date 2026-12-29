// K17: Candidate Accessory Evidence & Version Compatibility Guard.
//
// Strictly collects CANDIDATE relations from public listing evidence:
// - Never asserts "standard configuration" or "compatible" without human/manufacturer review.
// - Seller omission ("未提及") does NOT prove a part is absent or present.
// - Hard-blocks cross-edition incompatible part recommendations (e.g. DX vs CSM,
//   SHF standard vs SHF Shinkocchou, first_edition vs memorial/reissue).
// - Prevents missing-part / box-only listings from being misrecommended as complete sets.

import { normalizeCatalogText, resolveCatalogEntry } from "./index.js";

export type EditionLineKey =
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

export type AccessoryEvidenceListing = {
  listingId: string;
  physicalUnitGroupId?: string;
  productKey: string;
  editionLine?: EditionLineKey;
  titleRaw: string;
  descriptionRaw?: string | null;
  hasMainBody?: boolean | null;
  mentionedIncludedParts: readonly string[];
  mentionedMissingParts: readonly string[];
  mentionedOptionalParts?: readonly string[];
};

export type CandidateAccessoryRelation = {
  candidateId: string;
  productKey: string;
  editionLine: EditionLineKey;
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
  /** Explicitly reminds consumers that seller silence never proves absence or official spec. */
  epistemicNote: string;
  reviewedBy?: string;
  reviewedAt?: string;
  reviewReason?: string;
};

export type AccessoryCompatibilityCheck = {
  sourceProductKey: string;
  sourceEditionLine: EditionLineKey;
  targetProductKey: string;
  targetEditionLine: EditionLineKey;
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

export type MissingPartRecommendationGuardResult = {
  listingId: string;
  allowRecommendAsComplete: boolean;
  allowRecommendComplementaryPart: boolean;
  unmentionedPartsCount: number;
  unmentionedDoesNotProveMissing: true;
  blockReasons: string[];
};

export type AccessoryEvidenceConfig = {
  enabled: boolean;
  shadow: boolean;
  minListingsForUsuallyIncluded: number;
  usuallyIncludedRatioThreshold: number;
  commonlyMissingRatioThreshold: number;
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

export function accessoryEvidenceConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): AccessoryEvidenceConfig {
  return {
    enabled: envBool(env, "ACCESSORY_EVIDENCE_ENABLED", true),
    shadow: envBool(env, "ACCESSORY_EVIDENCE_SHADOW", true),
    minListingsForUsuallyIncluded: 3,
    usuallyIncludedRatioThreshold: 0.6,
    commonlyMissingRatioThreshold: 0.25,
  };
}

/**
 * Pairs of edition lines that are structurally incompatible in scale, molding,
 * electronics, or connectors (e.g. DX vs CSM belts/gimmicks, standard SHF vs Shinkocchou).
 */
const INCOMPATIBLE_EDITION_PAIRS: ReadonlyArray<readonly [EditionLineKey, EditionLineKey]> =
  [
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

export function detectEditionLineFromText(text: string): EditionLineKey {
  const resolved = resolveCatalogEntry("edition_line", text);
  if (!resolved) return "unknown";
  const key = resolved.value.key as EditionLineKey;
  if (
    key === "dx" ||
    key === "csm" ||
    key === "csg" ||
    key === "shf_standard" ||
    key === "shf_shinkocchou" ||
    key === "sic" ||
    key === "memorial" ||
    key === "super_best" ||
    key === "first_edition" ||
    key === "reissue_edition"
  ) {
    return key;
  }
  return "unknown";
}

export function areEditionsIncompatible(
  left: EditionLineKey,
  right: EditionLineKey,
): boolean {
  if (left === right) return false;
  if (left === "unknown" || right === "unknown") return false;
  return INCOMPATIBLE_EDITION_PAIRS.some(
    ([a, b]) => (a === left && b === right) || (a === right && b === left),
  );
}

function normalizePartName(part: string): string {
  return normalizeCatalogText(part);
}

/**
 * Builds CANDIDATE-ONLY accessory relations from multiple public listings for a
 * given product + edition. Deduplicates by physicalUnitGroupId so relists never
 * inflate evidence counts.
 */
export function extractAccessoryCandidates(
  listings: readonly AccessoryEvidenceListing[],
  config: AccessoryEvidenceConfig = accessoryEvidenceConfigFromEnv(),
): CandidateAccessoryRelation[] {
  if (!config.enabled || listings.length === 0) return [];

  // Group by (productKey, editionLine) and deduplicate by physicalUnitGroupId
  const groups = new Map<
    string,
    {
      productKey: string;
      editionLine: EditionLineKey;
      units: Map<string, AccessoryEvidenceListing>;
    }
  >();

  for (const listing of listings) {
    const editionLine =
      listing.editionLine && listing.editionLine !== "unknown"
        ? listing.editionLine
        : detectEditionLineFromText(
            `${listing.titleRaw} ${listing.descriptionRaw ?? ""}`,
          );
    const groupKey = `${listing.productKey}::${editionLine}`;
    let group = groups.get(groupKey);
    if (!group) {
      group = {
        productKey: listing.productKey,
        editionLine,
        units: new Map(),
      };
      groups.set(groupKey, group);
    }
    const unitId = listing.physicalUnitGroupId || listing.listingId;
    if (!group.units.has(unitId)) {
      group.units.set(unitId, { ...listing, editionLine });
    }
  }

  const candidates: CandidateAccessoryRelation[] = [];
  for (const group of groups.values()) {
    const total = group.units.size;
    if (total === 0) continue;

    const partStats = new Map<
      string,
      { displayName: string; included: number; missing: number; optional: number }
    >();

    for (const unit of group.units.values()) {
      const seenIncluded = new Set<string>();
      for (const raw of unit.mentionedIncludedParts) {
        const norm = normalizePartName(raw);
        if (!norm || seenIncluded.has(norm)) continue;
        seenIncluded.add(norm);
        const stat = partStats.get(norm) ?? {
          displayName: raw.trim(),
          included: 0,
          missing: 0,
          optional: 0,
        };
        stat.included += 1;
        partStats.set(norm, stat);
      }

      const seenMissing = new Set<string>();
      for (const raw of unit.mentionedMissingParts) {
        const norm = normalizePartName(raw);
        if (!norm || seenMissing.has(norm)) continue;
        seenMissing.add(norm);
        const stat = partStats.get(norm) ?? {
          displayName: raw.trim(),
          included: 0,
          missing: 0,
          optional: 0,
        };
        stat.missing += 1;
        partStats.set(norm, stat);
      }

      const seenOptional = new Set<string>();
      for (const raw of unit.mentionedOptionalParts ?? []) {
        const norm = normalizePartName(raw);
        if (!norm || seenOptional.has(norm)) continue;
        seenOptional.add(norm);
        const stat = partStats.get(norm) ?? {
          displayName: raw.trim(),
          included: 0,
          missing: 0,
          optional: 0,
        };
        stat.optional += 1;
        partStats.set(norm, stat);
      }
    }

    for (const [normPart, stat] of partStats.entries()) {
      const includeRatio = Number((stat.included / total).toFixed(4));
      const missingRatio = Number((stat.missing / total).toFixed(4));

      if (
        stat.missing > 0 &&
        missingRatio >= config.commonlyMissingRatioThreshold
      ) {
        candidates.push({
          candidateId: `acc:${group.productKey}:${group.editionLine}:${normPart}:missing`,
          productKey: group.productKey,
          editionLine: group.editionLine,
          partCanonicalName: stat.displayName,
          relationKind: "commonly_missing_candidate",
          mentionCount: stat.included,
          missingMentionCount: stat.missing,
          totalIndependentListings: total,
          mentionRatio: missingRatio,
          candidateOnly: true,
          verificationStatus: "candidate",
          epistemicNote:
            "候选常缺件关系：仅反映公开商品描述频次，未经人工/厂商核实前不作官方标准配置断言；卖家未写某件不代表缺失。",
        });
      }

      if (
        total >= config.minListingsForUsuallyIncluded &&
        includeRatio >= config.usuallyIncludedRatioThreshold
      ) {
        candidates.push({
          candidateId: `acc:${group.productKey}:${group.editionLine}:${normPart}:usually_included`,
          productKey: group.productKey,
          editionLine: group.editionLine,
          partCanonicalName: stat.displayName,
          relationKind: "usually_included_candidate",
          mentionCount: stat.included,
          missingMentionCount: stat.missing,
          totalIndependentListings: total,
          mentionRatio: includeRatio,
          candidateOnly: true,
          verificationStatus: "candidate",
          epistemicNote:
            "候选通常包含关系：仅反映多条公开商品出现频次，未经厂商或人工审核不可声称官方标配。",
        });
      } else if (stat.optional > 0 || stat.included > 0) {
        candidates.push({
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

  return candidates.sort((a, b) => b.mentionRatio - a.mentionRatio);
}

/**
 * Checks whether a candidate replacement/complementary part from one listing
 * can be paired with another listing. Strictly blocks incompatible versions
 * (DX vs CSM, normal SHF vs Shinkocchou, etc.) and different products.
 */
export function checkAccessoryVersionCompatibility(input: {
  sourceProductKey: string;
  sourceEditionLine: EditionLineKey;
  targetProductKey: string;
  targetEditionLine: EditionLineKey;
  partName: string;
}): AccessoryCompatibilityCheck {
  if (input.sourceProductKey !== input.targetProductKey) {
    return {
      ...input,
      compatible: false,
      candidateOnly: true,
      verificationStatus: "blocked_incompatible",
      reason: "different_product_incompatible",
      warningZh: `不同商品型号 (${input.sourceProductKey} vs ${input.targetProductKey})，禁止推荐配件互补`,
    };
  }

  if (areEditionsIncompatible(input.sourceEditionLine, input.targetEditionLine)) {
    return {
      ...input,
      compatible: false,
      candidateOnly: true,
      verificationStatus: "blocked_incompatible",
      reason: "edition_incompatible",
      warningZh: `版本不兼容 (${input.sourceEditionLine} vs ${input.targetEditionLine})，禁止将 ${input.partName} 推荐为可替代配件`,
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
      warningZh: "存在未知版本，未经人工核实禁止声称配件兼容",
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

/**
 * Guards against missing-part misrecommendation:
 * - Blocks recommending a listing with explicit missing parts or missing main body
 *   as a complete set.
 * - Treats unmentioned parts as unknown (unmentionedDoesNotProveMissing = true).
 * - Blocks complementary part recommendations if version compatibility fails or
 *   candidate relation has not been human-approved.
 */
export function guardMissingPartRecommendation(input: {
  listing: AccessoryEvidenceListing;
  knownCandidates: readonly CandidateAccessoryRelation[];
  proposedComplementaryPart?: {
    partName: string;
    donorProductKey: string;
    donorEditionLine: EditionLineKey;
    humanApprovedRelation?: boolean;
  };
}): MissingPartRecommendationGuardResult {
  const blockReasons: string[] = [];
  const listing = input.listing;
  const editionLine =
    listing.editionLine && listing.editionLine !== "unknown"
      ? listing.editionLine
      : detectEditionLineFromText(
          `${listing.titleRaw} ${listing.descriptionRaw ?? ""}`,
        );

  if (listing.hasMainBody === false) {
    blockReasons.push("missing_main_body_or_box_only");
  }
  if (listing.mentionedMissingParts.length > 0) {
    blockReasons.push(
      `explicit_missing_parts:${listing.mentionedMissingParts.join(",")}`,
    );
  }

  const includedNorm = new Set(
    listing.mentionedIncludedParts.map(normalizePartName),
  );
  const missingNorm = new Set(
    listing.mentionedMissingParts.map(normalizePartName),
  );
  const usuallyIncluded = input.knownCandidates.filter(
    (c) =>
      c.productKey === listing.productKey &&
      c.editionLine === editionLine &&
      c.relationKind === "usually_included_candidate",
  );
  const unmentionedPartsCount = usuallyIncluded.filter((c) => {
    const norm = normalizePartName(c.partCanonicalName);
    return !includedNorm.has(norm) && !missingNorm.has(norm);
  }).length;

  let allowRecommendComplementaryPart = true;
  if (input.proposedComplementaryPart) {
    const compat = checkAccessoryVersionCompatibility({
      sourceProductKey: input.proposedComplementaryPart.donorProductKey,
      sourceEditionLine: input.proposedComplementaryPart.donorEditionLine,
      targetProductKey: listing.productKey,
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
  } else {
    allowRecommendComplementaryPart = false;
  }

  return {
    listingId: listing.listingId,
    allowRecommendAsComplete:
      listing.hasMainBody !== false && listing.mentionedMissingParts.length === 0,
    allowRecommendComplementaryPart,
    unmentionedPartsCount,
    unmentionedDoesNotProveMissing: true,
    blockReasons,
  };
}

export function reviewAccessoryCandidate(
  candidate: CandidateAccessoryRelation,
  decision: {
    status: "approved" | "rejected";
    accountId: string;
    reason?: string;
    now?: Date;
  },
): CandidateAccessoryRelation {
  return {
    ...candidate,
    verificationStatus: decision.status,
    reviewedBy: decision.accountId,
    reviewedAt: (decision.now ?? new Date()).toISOString(),
    ...(decision.reason ? { reviewReason: decision.reason } : {}),
  };
}
