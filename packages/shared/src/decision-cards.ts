// K13: Two-Person Decision Cards, Dual Boards, Needs-Facts Questions,
// Claim Leasing, Deduplicated Alerts, Per-User Feedback, Draft-Only Inquiry
// Scripts, and Strict Public/Private Cache Isolation.
//
// Depends on:
// - K09 structured extraction (version, mainBody, accessories, shipping, pickup)
// - K10 physical-unit clustering (dedupe by physical unit group)
// - K11 price & sold-event stratification (E1-E4)
// - K12 comparable market valuation & local resale cost scenarios
//
// Hard guarantees:
// - Japan relative-value board and Resale candidate board are strictly separated
//   and NEVER share a profit score.
// - Every monetary amount displayed on a card carries explicit provenance.
// - Inquiry scripts are strictly draft-only; zero auto-send, bidding, or buying.
// - Private costs/targets/partner splits NEVER enter shared public caches.
// - Works 100% locally when AI is unavailable / AI_EGRESS_DISABLED=true.

import {
  readSharedEntityLayering,
  type SharedPhysicalUnitLink,
} from "./entity-layering-state.js";
import type {
  ComparableMarketValuation,
  LocalResaleCostScenarioResult,
} from "./market-valuation.js";
import type {
  PriceEventAuditRecord,
  PriceEvidenceTier,
  ShippingFeeBasis,
} from "./price-event-audit.js";
import {
  extractStructuredProductFacts,
  type StructuredProductExtraction,
} from "./product-extraction.js";

export type DecisionCardSwitches = {
  enabled: boolean;
  shadowMode: boolean;
  leaseDurationMs: number;
  dailyAlertLimit: number;
  boardTopLimit: number;
  aiEgressDisabled: boolean;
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

function parseIntEnv(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

export function decisionCardSwitchesFromEnv(
  env: Record<string, string | undefined> = process.env,
): DecisionCardSwitches {
  return {
    enabled: parseBoolEnv(env, "DECISION_CARDS_ENABLED", true),
    shadowMode: parseBoolEnv(env, "DECISION_CARDS_SHADOW", false),
    leaseDurationMs: parseIntEnv(
      env,
      "DECISION_CARD_LEASE_MS",
      900_000,
      30_000,
      7_200_000,
    ),
    dailyAlertLimit: parseIntEnv(env, "DECISION_ALERT_DAILY_LIMIT", 6, 1, 50),
    boardTopLimit: parseIntEnv(env, "DECISION_BOARD_TOP_LIMIT", 20, 1, 100),
    aiEgressDisabled: parseBoolEnv(env, "AI_EGRESS_DISABLED", false),
  };
}

export type DecisionBoardKind =
  | "japan_value"
  | "resale_candidate"
  | "needs_facts";

export type DecisionCardStatus =
  | "unreviewed"
  | "claimed"
  | "needs_facts"
  | "skipped"
  | "handled";

export type MoneyProvenanceSource =
  | "listing_source"
  | "japan_e1_comparable"
  | "japan_e2_comparable"
  | "china_market_comparison"
  | "local_cost_formula"
  | "local_stress_scenario"
  | "unknown";

export interface MoneyAmountWithProvenance {
  amount: number | null;
  currency: "JPY" | "CNY";
  label: string;
  source: MoneyProvenanceSource;
  sourceDetail: string;
  evidenceTier: PriceEvidenceTier | "local_input" | "unknown";
  feeBasis?: ShippingFeeBasis | "local_total" | "unknown";
  sampleCount?: number | null;
  observedAt?: string | null;
  isSimulationOnly?: boolean;
}

export interface DecisionClaimLease {
  claimedById: string;
  claimedByName: string;
  claimedAt: string;
  expiresAt: string;
  leaseVersion: number;
  status: "active" | "expired" | "revoked";
  revokedAt?: string | null;
  revokedById?: string | null;
  revokeReason?: string | null;
}

export type FactCorrectionCode =
  | "wrong_ip"
  | "wrong_version"
  | "parts_as_complete"
  | "wrong_shipping"
  | "wrong_quantity"
  | "wrong_merge"
  | "inactive_listing"
  | "insufficient_comps";

export type PersonalPreferenceCode = "missed_opportunity" | "no_need_to_buy";

export type DecisionFeedbackCode = FactCorrectionCode | PersonalPreferenceCode;

export const FACT_CORRECTION_CODES: readonly FactCorrectionCode[] = [
  "wrong_ip",
  "wrong_version",
  "parts_as_complete",
  "wrong_shipping",
  "wrong_quantity",
  "wrong_merge",
  "inactive_listing",
  "insufficient_comps",
] as const;

export const PERSONAL_PREFERENCE_CODES: readonly PersonalPreferenceCode[] = [
  "missed_opportunity",
  "no_need_to_buy",
] as const;

export interface PerUserDecisionFeedback {
  id: string;
  itemId: string;
  accountId: string;
  accountName: string;
  kind: "fact_correction" | "personal_preference";
  code: DecisionFeedbackCode;
  field?: string | null;
  oldValue?: unknown;
  newValue?: unknown;
  evidenceSnippet?: string | null;
  note?: string | null;
  createdAt: string;
}

export interface DecisionKeyQuestion {
  id: string;
  field:
    | "accessories"
    | "functionality"
    | "shipping"
    | "main_body"
    | "combined_shipping"
    | "china_reference"
    | "exchange_rate"
    | "local_costs"
    | "photos";
  questionZh: string;
  questionJa: string | null;
  impact: "blocks_valuation" | "changes_max_price" | "risk_verification";
  alreadyAnswered: boolean;
  answerEvidence?: string | null;
}

export interface DecisionCardAmounts {
  listingPrice: MoneyAmountWithProvenance;
  shippingFee: MoneyAmountWithProvenance;
  comparableTotal: MoneyAmountWithProvenance;
  japanReferenceP50: MoneyAmountWithProvenance;
  japanReferenceRangeMin: MoneyAmountWithProvenance | null;
  japanReferenceRangeMax: MoneyAmountWithProvenance | null;
  chinaReference: MoneyAmountWithProvenance | null;
}

export interface PrivateDecisionOverlay {
  accountId: string;
  localOnly: true;
  neverShareCache: true;
  targetContributionJpy: number | null;
  partnerAdvanceRatio: number | null;
  conservativeContribution: MoneyAmountWithProvenance | null;
  maxAcceptableItemPrice: MoneyAmountWithProvenance | null;
  stressContribution: MoneyAmountWithProvenance | null;
  scenarioStatus: LocalResaleCostScenarioResult["status"] | "not_evaluated";
  profitClaimAllowed: boolean;
  missingPrivateFacts: string[];
}

export interface DecisionCard {
  contractVersion: "k13-v1";
  itemId: string;
  physicalUnitGroupId: string;
  board: DecisionBoardKind;
  status: DecisionCardStatus;
  shadowOnly: boolean;
  aiMode: "ai_assisted" | "local_only";
  isExpired: boolean;
  expiredReason: string | null;
  isUrgent: boolean;
  urgentReason: string | null;
  titleRaw: string;
  titleZh: string | null;
  sourceKey: string;
  sourceName: string;
  sourceUrl: string;
  updatedAt: string;
  versionSummary: string;
  completenessSummary: string;
  strongestCounterEvidence: string | null;
  nextAction: string;
  japanScore: number | null;
  resaleScore: number | null;
  discountRate: number | null;
  referenceSampleCount: number;
  amounts: DecisionCardAmounts;
  missingFacts: string[];
  keyQuestions: DecisionKeyQuestion[];
  claim: DecisionClaimLease | null;
  claimHistoryCount: number;
  feedbackByUser: Record<string, PerUserDecisionFeedback[]>;
  priceFingerprint: string;
  factsFingerprint: string;
  /** Strictly populated ONLY on per-account private responses, NEVER in shared cache. */
  privateOverlay?: PrivateDecisionOverlay | null;
}

export interface StoredDecisionCardState {
  status: DecisionCardStatus;
  claim: DecisionClaimLease | null;
  claimHistory: DecisionClaimLease[];
  feedback: PerUserDecisionFeedback[];
  updatedAt: string;
}

export function extractStoredDecisionCardState(
  extractionEvidence: unknown,
): StoredDecisionCardState {
  const fallback: StoredDecisionCardState = {
    status: "unreviewed",
    claim: null,
    claimHistory: [],
    feedback: [],
    updatedAt: new Date(0).toISOString(),
  };
  if (
    !extractionEvidence ||
    typeof extractionEvidence !== "object" ||
    Array.isArray(extractionEvidence)
  ) {
    return fallback;
  }
  const root = extractionEvidence as Record<string, unknown>;
  const raw = root.__decisionCard;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return fallback;
  }
  const obj = raw as Record<string, unknown>;
  const statusRaw = obj.status;
  const status: DecisionCardStatus =
    statusRaw === "unreviewed" ||
    statusRaw === "claimed" ||
    statusRaw === "needs_facts" ||
    statusRaw === "skipped" ||
    statusRaw === "handled"
      ? statusRaw
      : "unreviewed";
  const claim =
    obj.claim && typeof obj.claim === "object" && !Array.isArray(obj.claim)
      ? (obj.claim as DecisionClaimLease)
      : null;
  const claimHistory = Array.isArray(obj.claimHistory)
    ? (obj.claimHistory as DecisionClaimLease[])
    : [];
  const feedback = Array.isArray(obj.feedback)
    ? (obj.feedback as PerUserDecisionFeedback[])
    : [];
  return {
    status,
    claim,
    claimHistory,
    feedback,
    updatedAt:
      typeof obj.updatedAt === "string"
        ? obj.updatedAt
        : new Date(0).toISOString(),
  };
}

export function resolveEffectiveClaimLease(
  claim: DecisionClaimLease | null,
  now: Date = new Date(),
): DecisionClaimLease | null {
  if (!claim) return null;
  if (claim.status === "revoked") return claim;
  const expiresMs = Date.parse(claim.expiresAt);
  if (Number.isFinite(expiresMs) && expiresMs <= now.getTime()) {
    return {
      ...claim,
      status: "expired",
    };
  }
  return claim;
}

export type ClaimAttemptResult =
  | {
      ok: true;
      state: StoredDecisionCardState;
      lease: DecisionClaimLease;
      tookOverExpired: boolean;
    }
  | {
      ok: false;
      code: "ITEM_EXPIRED" | "CLAIM_CONFLICT";
      message: string;
      conflictWith?: {
        claimedById: string;
        claimedByName: string;
        expiresAt: string;
        leaseVersion: number;
      };
    };

export function evaluateClaimAttempt(params: {
  currentState: StoredDecisionCardState;
  accountId: string;
  accountName: string;
  isItemExpired: boolean;
  expiredReason?: string | null;
  leaseDurationMs: number;
  now?: Date;
}): ClaimAttemptResult {
  const now = params.now ?? new Date();
  if (params.isItemExpired) {
    return {
      ok: false,
      code: "ITEM_EXPIRED",
      message: params.expiredReason || "该商品已过期或不可购买，无法认领",
    };
  }

  const effective = resolveEffectiveClaimLease(params.currentState.claim, now);
  if (
    effective &&
    effective.status === "active" &&
    effective.claimedById !== params.accountId
  ) {
    return {
      ok: false,
      code: "CLAIM_CONFLICT",
      message: `已被 ${effective.claimedByName} 认领，租约截止 ${effective.expiresAt}`,
      conflictWith: {
        claimedById: effective.claimedById,
        claimedByName: effective.claimedByName,
        expiresAt: effective.expiresAt,
        leaseVersion: effective.leaseVersion,
      },
    };
  }

  const tookOverExpired = Boolean(
    effective &&
      effective.status === "expired" &&
      effective.claimedById !== params.accountId,
  );
  const nextVersion = (effective?.leaseVersion ?? 0) + 1;
  const history = [...params.currentState.claimHistory];
  if (effective && effective.status === "expired") {
    history.push(effective);
  }

  const lease: DecisionClaimLease = {
    claimedById: params.accountId,
    claimedByName: params.accountName,
    claimedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + params.leaseDurationMs).toISOString(),
    leaseVersion: nextVersion,
    status: "active",
  };

  return {
    ok: true,
    lease,
    tookOverExpired,
    state: {
      ...params.currentState,
      status: "claimed",
      claim: lease,
      claimHistory: history.slice(-20),
      updatedAt: now.toISOString(),
    },
  };
}

export function evaluateRevokeClaim(params: {
  currentState: StoredDecisionCardState;
  accountId: string;
  reason?: string | null;
  hasMissingFacts: boolean;
  now?: Date;
}):
  | { ok: true; state: StoredDecisionCardState; revokedLease: DecisionClaimLease }
  | { ok: false; code: "NOT_CLAIMED" | "NOT_OWNER"; message: string } {
  const now = params.now ?? new Date();
  const effective = resolveEffectiveClaimLease(params.currentState.claim, now);
  if (!effective || effective.status !== "active") {
    return {
      ok: false,
      code: "NOT_CLAIMED",
      message: "当前没有生效中的认领租约",
    };
  }
  if (effective.claimedById !== params.accountId) {
    return {
      ok: false,
      code: "NOT_OWNER",
      message: `仅认领人 ${effective.claimedByName} 可在租约期内主动撤销`,
    };
  }
  const revokedLease: DecisionClaimLease = {
    ...effective,
    status: "revoked",
    revokedAt: now.toISOString(),
    revokedById: params.accountId,
    revokeReason: params.reason?.trim() || "主动撤销认领",
  };
  return {
    ok: true,
    revokedLease,
    state: {
      ...params.currentState,
      status: params.hasMissingFacts ? "needs_facts" : "unreviewed",
      claim: revokedLease,
      claimHistory: [...params.currentState.claimHistory, revokedLease].slice(
        -20,
      ),
      updatedAt: now.toISOString(),
    },
  };
}

export function resolvePhysicalUnitGroupId(
  itemId: string,
  extractionEvidence: unknown,
): string {
  const links: SharedPhysicalUnitLink[] = readSharedEntityLayering(
    extractionEvidence,
  ).physicalUnitLinks.filter(
    (link) => link.status === "active" && !link.shadowOnly,
  );
  if (links.length === 0) return `unit:${itemId}`;
  const sorted = [...links].sort((a, b) => a.groupId.localeCompare(b.groupId));
  return sorted[0]!.groupId;
}

export function deriveDecisionKeyQuestions(params: {
  extraction: StructuredProductExtraction;
  missingCostFacts?: readonly string[];
  chinaSourceEnabled: boolean;
  hasChinaReference: boolean;
}): DecisionKeyQuestion[] {
  const questions: DecisionKeyQuestion[] = [];
  const ext = params.extraction;

  // 1. Main body / box-only check
  if (
    ext.mainBody.status === "missing" ||
    ext.mainBody.status === "packaging_or_parts_only" ||
    ext.mainBody.fieldStatus === "unknown"
  ) {
    questions.push({
      id: "q_main_body",
      field: "main_body",
      questionZh: "确认是否包含商品本体（避免空箱或纯配件）",
      questionJa:
        "本体は付属しておりますでしょうか？（箱・パーツのみではないか確認させてください）",
      impact: "blocks_valuation",
      alreadyAnswered: false,
    });
  } else {
    questions.push({
      id: "q_main_body",
      field: "main_body",
      questionZh: "本体已明确存在",
      questionJa: null,
      impact: "risk_verification",
      alreadyAnswered: true,
      answerEvidence: ext.mainBody.evidence.join(" / ") || "已确认含本体",
    });
  }

  // 2. Accessories completeness
  const accessoriesKnown = ext.accessories.status === "complete";
  if (!accessoriesKnown) {
    questions.push({
      id: "q_accessories",
      field: "accessories",
      questionZh: "核实配件是否有缺件、说明书及内包装是否齐全",
      questionJa: "付属品に欠品はありますか。",
      impact: "changes_max_price",
      alreadyAnswered: false,
    });
  } else {
    questions.push({
      id: "q_accessories",
      field: "accessories",
      questionZh: "配件齐全已说明",
      questionJa: null,
      impact: "changes_max_price",
      alreadyAnswered: true,
      answerEvidence: ext.accessories.evidence.join(" / ") || "配件齐全",
    });
  }

  // 3. Functionality status
  const funcKnown =
    ext.functionality.status === "working" ||
    ext.functionality.status === "not_applicable";
  if (!funcKnown) {
    questions.push({
      id: "q_functionality",
      field: "functionality",
      questionZh: "核实声光/联动功能是否已测试正常，有无电池漏液",
      questionJa: "動作確認の範囲（音声・発光・電池液漏れの有無）を教えていただけますか。",
      impact: "changes_max_price",
      alreadyAnswered: false,
    });
  } else {
    questions.push({
      id: "q_functionality",
      field: "functionality",
      questionZh: "功能已确认",
      questionJa: null,
      impact: "risk_verification",
      alreadyAnswered: true,
      answerEvidence: ext.functionality.evidence.join(" / ") || "已确认正常",
    });
  }

  // 4. Shipping fee / COD
  const shippingKnown =
    ext.shipping.payer === "seller_included" ||
    (ext.shipping.payer === "fixed_fee" && ext.shipping.feeYen != null);
  if (!shippingKnown) {
    questions.push({
      id: "q_shipping",
      field: "shipping",
      questionZh:
        ext.shipping.payer === "buyer_cod"
          ? "当前为着払い（到付），需确认发往收货地的预计日邮金额"
          : "日邮方式与金额未知，需确认是否包邮或具体送料",
      questionJa: "送料は着払いでしょうか？また、おおよその発送サイズを教えていただけますか。",
      impact: "blocks_valuation",
      alreadyAnswered: false,
    });
  } else {
    questions.push({
      id: "q_shipping",
      field: "shipping",
      questionZh: "运费口径已明确",
      questionJa: null,
      impact: "blocks_valuation",
      alreadyAnswered: true,
      answerEvidence:
        ext.shipping.payer === "seller_included"
          ? "送料込み (¥0)"
          : `固定送料 ¥${ext.shipping.feeYen}`,
    });
  }

  // 5. Missing images
  if (
    ext.visualEvidence.status === "missing_images" ||
    ext.visualEvidence.status === "photos_required_for_completeness"
  ) {
    questions.push({
      id: "q_photos",
      field: "photos",
      questionZh: "缺少清晰实拍图，无法从文字确认成色与附件",
      questionJa: "本体と付属品全体が分かるお写真を追加いただくことは可能でしょうか。",
      impact: "risk_verification",
      alreadyAnswered: false,
    });
  }

  // 6. Local cost/market missing facts (internal-only, no seller Japanese ask)
  const costMissing = params.missingCostFacts ?? [];
  if (costMissing.some((m) => m.includes("exchange_rate"))) {
    questions.push({
      id: "q_exchange_rate",
      field: "exchange_rate",
      questionZh: "本地汇率缺失、过期或方向有误，需刷新 CNY/JPY 汇率",
      questionJa: null,
      impact: "blocks_valuation",
      alreadyAnswered: false,
    });
  }
  if (
    params.chinaSourceEnabled &&
    (!params.hasChinaReference ||
      costMissing.some((m) => m.includes("china_price")))
  ) {
    questions.push({
      id: "q_china_reference",
      field: "china_reference",
      questionZh: "缺少有效且新鲜的中国同版价格证据，无法进入转售候选榜",
      questionJa: null,
      impact: "blocks_valuation",
      alreadyAnswered: false,
    });
  }
  if (
    costMissing.some(
      (m) =>
        m.includes("international_shipping") ||
        m.includes("platform_fee") ||
        m.includes("china_fulfillment") ||
        m.includes("weight_or_volume"),
    )
  ) {
    questions.push({
      id: "q_local_costs",
      field: "local_costs",
      questionZh: "缺少本地国际运费、重量/体积或平台费率，请补充后再算净收益",
      questionJa: null,
      impact: "blocks_valuation",
      alreadyAnswered: false,
    });
  }

  return questions;
}

export interface BuildDecisionCardInput {
  itemId: string;
  titleRaw: string;
  titleZh?: string | null;
  descriptionRaw?: string | null;
  conditionRaw?: string | null;
  sourceKey: string;
  sourceName: string;
  sourceUrl: string;
  priceCurrent: number;
  shippingFee?: number | null;
  shippingStatus?: string | null;
  imageCount?: number | null;
  status: string;
  listingType?: string | null;
  auctionEndAt?: Date | string | null;
  updatedAt?: Date | string | null;
  extractionEvidence?: unknown;
  priceAudit?: PriceEventAuditRecord | null;
  comparableValuation?: ComparableMarketValuation | null;
  chinaReference?: {
    priceCny: number;
    evidenceTier: PriceEvidenceTier;
    sampleCount?: number | null;
    observedAt?: string | null;
    sourceDetail: string;
  } | null;
  chinaSourceEnabled?: boolean;
  localCostScenario?: LocalResaleCostScenarioResult | null;
  privateCostContext?: {
    accountId: string;
    targetContributionJpy?: number | null;
    partnerAdvanceRatio?: number | null;
  } | null;
  switches?: DecisionCardSwitches;
  now?: Date;
}

export function buildDecisionCard(input: BuildDecisionCardInput): DecisionCard {
  const now = input.now ?? new Date();
  const switches = input.switches ?? decisionCardSwitchesFromEnv();
  const stored = extractStoredDecisionCardState(input.extractionEvidence);
  const extraction = extractStructuredProductFacts({
    id: input.itemId,
    titleRaw: input.titleRaw,
    descriptionRaw: input.descriptionRaw,
    conditionRaw: input.conditionRaw,
    shippingFee: input.shippingFee,
    shippingStatus: input.shippingStatus,
    imageCount: input.imageCount,
    sourceKey: input.sourceKey,
  });

  const updatedAtIso = input.updatedAt
    ? new Date(input.updatedAt).toISOString()
    : now.toISOString();
  const auctionEndMs = input.auctionEndAt
    ? new Date(input.auctionEndAt).getTime()
    : null;
  const auctionEnded =
    input.listingType === "auction" &&
    auctionEndMs !== null &&
    Number.isFinite(auctionEndMs) &&
    auctionEndMs <= now.getTime();
  const statusExpired =
    input.status === "sold" ||
    input.status === "ended" ||
    input.status === "reserved";
  const isExpired = statusExpired || auctionEnded;
  const expiredReason = statusExpired
    ? `商品状态已变更为 ${input.status}`
    : auctionEnded
      ? "拍卖已结束"
      : null;

  const auctionMinutesLeft =
    input.listingType === "auction" &&
    auctionEndMs !== null &&
    Number.isFinite(auctionEndMs) &&
    auctionEndMs > now.getTime()
      ? (auctionEndMs - now.getTime()) / 60_000
      : null;
  const isUrgent =
    !isExpired && auctionMinutesLeft !== null && auctionMinutesLeft <= 45;
  const urgentReason = isUrgent
    ? `距拍卖结束约 ${Math.max(1, Math.round(auctionMinutesLeft!))} 分钟`
    : null;

  const physicalUnitGroupId = resolvePhysicalUnitGroupId(
    input.itemId,
    input.extractionEvidence,
  );

  // Build explicit provenance for every single monetary amount on the card.
  const feeBasis: ShippingFeeBasis =
    input.comparableValuation?.subjectFeeBasis ??
    (extraction.shipping.payer === "seller_included"
      ? "seller_included"
      : extraction.shipping.payer === "buyer_cod"
        ? "buyer_cod"
        : input.shippingFee != null
          ? "fixed_known"
          : "unknown");

  const comparableTotalAmount =
    input.comparableValuation?.subjectComparablePriceJpy ??
    (feeBasis === "seller_included"
      ? input.priceCurrent
      : feeBasis === "fixed_known" && input.shippingFee != null
        ? input.priceCurrent + input.shippingFee
        : null);

  const valuation = input.comparableValuation ?? null;
  const refTier = valuation?.japanRelativeDiscount.referenceTier ?? null;
  const refBucket =
    refTier === "E1"
      ? valuation?.e1Summary
      : refTier === "E2"
        ? valuation?.e2Reference
        : valuation?.e1Summary ?? null;
  const refSampleCount = refBucket?.sampleCount ?? 0;

  const amounts: DecisionCardAmounts = {
    listingPrice: {
      amount: input.priceCurrent,
      currency: "JPY",
      label: "商品标价",
      source: "listing_source",
      sourceDetail: `${input.sourceName} 原页标价`,
      evidenceTier: input.priceAudit?.evidenceTier ?? "E3",
      feeBasis,
      observedAt: updatedAtIso,
    },
    shippingFee: {
      amount:
        feeBasis === "seller_included"
          ? 0
          : input.shippingFee != null
            ? input.shippingFee
            : null,
      currency: "JPY",
      label:
        feeBasis === "seller_included"
          ? "日邮（卖家包邮）"
          : feeBasis === "buyer_cod"
            ? "日邮（到付未知）"
            : input.shippingFee != null
              ? "日邮（固定运费）"
              : "日邮（未知）",
      source: feeBasis === "unknown" ? "unknown" : "listing_source",
      sourceDetail:
        extraction.shipping.evidence.join(" / ") ||
        `${input.sourceName} 运费说明`,
      evidenceTier: feeBasis === "unknown" ? "unknown" : "E3",
      feeBasis,
      observedAt: updatedAtIso,
    },
    comparableTotal: {
      amount: comparableTotalAmount,
      currency: "JPY",
      label: "含邮可比价",
      source: comparableTotalAmount != null ? "listing_source" : "unknown",
      sourceDetail:
        comparableTotalAmount != null
          ? `${input.sourceName} 标价 + 已核实日邮`
          : "运费或价格口径未明，暂不合并总额",
      evidenceTier: comparableTotalAmount != null ? "E3" : "unknown",
      feeBasis,
      observedAt: updatedAtIso,
    },
    japanReferenceP50: {
      amount: valuation?.japanRelativeDiscount.referenceP50Jpy ?? null,
      currency: "JPY",
      label:
        refTier === "E1"
          ? `日本 E1 参考中位 (${valuation?.windowUsed ?? "30d"})`
          : refTier === "E2"
            ? `日本 E2 售出可见价中位 (${valuation?.windowUsed ?? "30d"})`
            : "日本参考中位（样本不足）",
      source:
        refTier === "E1"
          ? "japan_e1_comparable"
          : refTier === "E2"
            ? "japan_e2_comparable"
            : "unknown",
      sourceDetail:
        refSampleCount > 0
          ? `同版可比独立样本 n=${refSampleCount} (${refBucket?.sourcesRepresented.join(", ") || input.sourceKey})`
          : valuation?.japanRelativeDiscount.reason ?? "无足够同版可比成交样本",
      evidenceTier: refTier ?? "unknown",
      feeBasis,
      sampleCount: refSampleCount,
      observedAt: valuation?.asOf ?? null,
    },
    japanReferenceRangeMin:
      refBucket && refBucket.minJpy != null
        ? {
            amount: refBucket.minJpy,
            currency: "JPY",
            label: "参考区间下界",
            source:
              refTier === "E2" ? "japan_e2_comparable" : "japan_e1_comparable",
            sourceDetail: `n=${refBucket.sampleCount} (${valuation?.windowUsed ?? "30d"})`,
            evidenceTier: refTier ?? "E1",
            sampleCount: refBucket.sampleCount,
            observedAt: valuation?.asOf ?? null,
          }
        : null,
    japanReferenceRangeMax:
      refBucket && refBucket.maxJpy != null
        ? {
            amount: refBucket.maxJpy,
            currency: "JPY",
            label: "参考区间上界",
            source:
              refTier === "E2" ? "japan_e2_comparable" : "japan_e1_comparable",
            sourceDetail: `n=${refBucket.sampleCount} (${valuation?.windowUsed ?? "30d"})`,
            evidenceTier: refTier ?? "E1",
            sampleCount: refBucket.sampleCount,
            observedAt: valuation?.asOf ?? null,
          }
        : null,
    chinaReference:
      input.chinaSourceEnabled && input.chinaReference
        ? {
            amount: input.chinaReference.priceCny,
            currency: "CNY",
            label:
              input.chinaReference.evidenceTier === "E3"
                ? "中国同版挂价（仅情景试算）"
                : "中国同版成交参考",
            source: "china_market_comparison",
            sourceDetail: input.chinaReference.sourceDetail,
            evidenceTier: input.chinaReference.evidenceTier,
            sampleCount: input.chinaReference.sampleCount ?? null,
            observedAt: input.chinaReference.observedAt ?? null,
            isSimulationOnly: input.chinaReference.evidenceTier === "E3",
          }
        : null,
  };

  const missingFacts: string[] = [];
  if (comparableTotalAmount == null) {
    missingFacts.push("missing_japan_shipping_or_comparable_total");
  }
  if (extraction.excludeFromCompletePriceComps) {
    missingFacts.push(...extraction.riskFlags);
  }
  if (input.localCostScenario?.missingFacts?.length) {
    missingFacts.push(...input.localCostScenario.missingFacts);
  }
  const uniqueMissingFacts = [...new Set(missingFacts)];

  const allQuestions = deriveDecisionKeyQuestions({
    extraction,
    missingCostFacts: input.localCostScenario?.missingFacts,
    chinaSourceEnabled: Boolean(input.chinaSourceEnabled),
    hasChinaReference: Boolean(input.chinaReference),
  });
  const unansweredQuestions = allQuestions.filter((q) => !q.alreadyAnswered);

  // Determine strongest counter-evidence
  let strongestCounterEvidence: string | null = null;
  if (extraction.riskFlags.includes("box_only")) {
    strongestCounterEvidence = "疑似空箱/仅包装（禁止套用整机参考价）";
  } else if (extraction.riskFlags.includes("main_body_missing")) {
    strongestCounterEvidence = "明确缺少本体（本体なし）";
  } else if (extraction.riskFlags.includes("cod_shipping")) {
    strongestCounterEvidence = "运费到付（着払い），总成本未明";
  } else if (extraction.riskFlags.includes("junk_item")) {
    strongestCounterEvidence = "故障/ジャンク品，需按损件估价";
  } else if (extraction.riskFlags.includes("untested_functionality")) {
    strongestCounterEvidence = "功能未测试（動作未確認）";
  } else if (valuation && valuation.counterEvidence.length > 0) {
    strongestCounterEvidence = valuation.counterEvidence[0]!.reasonDetail;
  } else if (refBucket && refBucket.gaps.length > 0) {
    strongestCounterEvidence = refBucket.gaps[0]!;
  }

  // Board classification & strictly separated scoring
  const discountRate = valuation?.japanRelativeDiscount.discountRate ?? null;
  const hasBlockingRisk =
    extraction.excludeFromCompletePriceComps ||
    comparableTotalAmount == null ||
    extraction.riskFlags.includes("cod_shipping");

  // Japan board score (0-100): ONLY discount + evidence + buyability (NO profit score)
  let japanScore: number | null = null;
  if (!hasBlockingRisk && discountRate !== null && refSampleCount >= 5) {
    const discountPart = Math.max(0, Math.min(1, discountRate / 0.45)) * 55;
    const evidencePart = (refSampleCount >= 10 ? 1 : 0.55) * 30;
    const buyabilityPart = (input.listingType === "direct" ? 1 : 0.7) * 15;
    japanScore = Math.round((discountPart + evidencePart + buyabilityPart) * 10) / 10;
  }

  // Resale board score (0-100): strictly requires China source enabled + ready local cost scenario
  let resaleScore: number | null = null;
  const resaleReady =
    Boolean(input.chinaSourceEnabled) &&
    Boolean(input.chinaReference) &&
    input.localCostScenario?.status === "ready" &&
    !hasBlockingRisk;
  if (resaleReady && input.localCostScenario) {
    const contrib =
      input.localCostScenario.base.conservativeContributionJpy ?? 0;
    const stress = input.localCostScenario.stress.contributionJpy ?? 0;
    const target = input.privateCostContext?.targetContributionJpy ?? 1500;
    const contribPart =
      Math.max(0, Math.min(1, contrib / Math.max(500, target * 2))) * 35;
    const stressPart = Math.max(0, Math.min(1, (stress + 1000) / 3000)) * 20;
    const evidencePart =
      (input.chinaReference?.evidenceTier === "E1" ? 1 : 0.65) * 20;
    const velocityPart = (refSampleCount >= 10 ? 0.85 : 0.5) * 15;
    const inventoryPart = 0.7 * 10;
    resaleScore =
      Math.round(
        (contribPart + stressPart + evidencePart + velocityPart + inventoryPart) *
          10,
      ) / 10;
  }

  let board: DecisionBoardKind;
  if (
    hasBlockingRisk ||
    input.localCostScenario?.status === "needs_facts" ||
    (japanScore === null && resaleScore === null)
  ) {
    board = "needs_facts";
  } else if (resaleScore !== null) {
    board = "resale_candidate";
  } else {
    board = "japan_value";
  }

  const effectiveClaim = resolveEffectiveClaimLease(stored.claim, now);
  let effectiveStatus: DecisionCardStatus = stored.status;
  if (effectiveStatus === "claimed" && effectiveClaim?.status !== "active") {
    effectiveStatus = board === "needs_facts" ? "needs_facts" : "unreviewed";
  } else if (effectiveStatus === "unreviewed" && board === "needs_facts") {
    effectiveStatus = "needs_facts";
  }

  const feedbackByUser: Record<string, PerUserDecisionFeedback[]> = {};
  for (const fb of stored.feedback) {
    const list = feedbackByUser[fb.accountId] ?? [];
    list.push(fb);
    feedbackByUser[fb.accountId] = list;
  }

  const versionParts = [
    extraction.version.productLine !== "unknown"
      ? extraction.version.productLine.toUpperCase()
      : "版次待核",
    extraction.version.releaseEdition !== "unknown"
      ? extraction.version.releaseEdition === "first"
        ? "初版"
        : "再版"
      : null,
  ].filter(Boolean);
  const completenessParts = [
    extraction.mainBody.status === "present"
      ? "含本体"
      : extraction.mainBody.status === "packaging_or_parts_only"
        ? "仅包装/配件"
        : extraction.mainBody.status === "missing"
          ? "缺本体"
          : "本体待核",
    extraction.accessories.status === "complete"
      ? "配件齐"
      : extraction.accessories.status === "missing_some"
        ? "有缺件"
        : "配件待核",
  ];

  const nextAction = isExpired
    ? "已结束，无需跟进"
    : board === "needs_facts"
      ? unansweredQuestions[0]?.questionZh ?? "补充关键事实后再评估"
      : effectiveClaim?.status === "active"
        ? `由 ${effectiveClaim.claimedByName} 跟进中`
        : board === "resale_candidate"
          ? "可认领复核中国参考并确认下单"
          : "可认领核实日本相对低价";

  const priceFingerprint = `${input.priceCurrent}:${input.shippingFee ?? "u"}:${feeBasis}`;
  const factsFingerprint = `${extraction.version.productLine}:${extraction.mainBody.status}:${extraction.accessories.status}:${extraction.riskFlags.join(",")}:${input.status}`;

  // Optional strictly-local private overlay (separated from shared public card)
  let privateOverlay: PrivateDecisionOverlay | null = null;
  if (input.privateCostContext) {
    const sc = input.localCostScenario ?? null;
    privateOverlay = {
      accountId: input.privateCostContext.accountId,
      localOnly: true,
      neverShareCache: true,
      targetContributionJpy:
        input.privateCostContext.targetContributionJpy ?? null,
      partnerAdvanceRatio:
        input.privateCostContext.partnerAdvanceRatio ?? null,
      conservativeContribution:
        sc && sc.base.conservativeContributionJpy != null
          ? {
              amount: sc.base.conservativeContributionJpy,
              currency: "JPY",
              label: "本地保守贡献额",
              source: "local_cost_formula",
              sourceDetail: "本地受控利润公式（未外发 AI）",
              evidenceTier: "local_input",
              feeBasis: "local_total",
              isSimulationOnly: sc.scenarioKind === "listing_simulation_only",
            }
          : null,
      maxAcceptableItemPrice:
        sc && sc.base.maxAcceptableJapanItemPriceJpy != null
          ? {
              amount: sc.base.maxAcceptableJapanItemPriceJpy,
              currency: "JPY",
              label: "本地最高可接受商品价",
              source: "local_cost_formula",
              sourceDetail: "按个人目标贡献额本地反算",
              evidenceTier: "local_input",
              feeBasis: "local_total",
              isSimulationOnly: sc.scenarioKind === "listing_simulation_only",
            }
          : null,
      stressContribution:
        sc && sc.stress.contributionJpy != null
          ? {
              amount: sc.stress.contributionJpy,
              currency: "JPY",
              label: "联合压力情景贡献额",
              source: "local_stress_scenario",
              sourceDetail: "售价-15% · 汇率-5% · 国际运费+20%",
              evidenceTier: "local_input",
              feeBasis: "local_total",
              isSimulationOnly: true,
            }
          : null,
      scenarioStatus: sc?.status ?? "not_evaluated",
      profitClaimAllowed: sc?.profitClaimAllowed ?? false,
      missingPrivateFacts: sc?.missingFacts ?? [],
    };
  }

  return {
    contractVersion: "k13-v1",
    itemId: input.itemId,
    physicalUnitGroupId,
    board,
    status: effectiveStatus,
    shadowOnly: switches.shadowMode,
    aiMode: switches.aiEgressDisabled ? "local_only" : "ai_assisted",
    isExpired,
    expiredReason,
    isUrgent,
    urgentReason,
    titleRaw: input.titleRaw,
    titleZh: input.titleZh ?? null,
    sourceKey: input.sourceKey,
    sourceName: input.sourceName,
    sourceUrl: input.sourceUrl,
    updatedAt: updatedAtIso,
    versionSummary: versionParts.join(" · "),
    completenessSummary: completenessParts.join(" · "),
    strongestCounterEvidence,
    nextAction,
    japanScore,
    resaleScore,
    discountRate,
    referenceSampleCount: refSampleCount,
    amounts,
    missingFacts: uniqueMissingFacts,
    keyQuestions: unansweredQuestions,
    claim: effectiveClaim,
    claimHistoryCount: stored.claimHistory.length,
    feedbackByUser,
    priceFingerprint,
    factsFingerprint,
    ...(privateOverlay ? { privateOverlay } : {}),
  };
}

export interface DualDecisionBoardsResult {
  asOf: string;
  shadowOnly: boolean;
  aiMode: "ai_assisted" | "local_only";
  dedupedPhysicalUnitCount: number;
  droppedDuplicateListingCount: number;
  expiredExcludedCount: number;
  japanValueBoard: DecisionCard[];
  resaleCandidateBoard: DecisionCard[];
  needsFactsQueue: DecisionCard[];
  expiredCards: DecisionCard[];
}

export function buildDualDecisionBoards(
  cards: readonly DecisionCard[],
  options: {
    topLimit?: number;
    includeExpired?: boolean;
    asOf?: Date;
    switches?: DecisionCardSwitches;
  } = {},
): DualDecisionBoardsResult {
  const switches = options.switches ?? decisionCardSwitchesFromEnv();
  const topLimit = options.topLimit ?? switches.boardTopLimit;
  const asOf = (options.asOf ?? new Date()).toISOString();

  // Deduplicate by physicalUnitGroupId: keep the highest-priority active listing
  // per independent physical unit.
  const bestByUnit = new Map<string, DecisionCard>();
  let droppedDuplicateListingCount = 0;

  const rankValue = (card: DecisionCard) => {
    const expiredPenalty = card.isExpired ? -10_000 : 0;
    const score =
      card.board === "resale_candidate"
        ? (card.resaleScore ?? 0) + 200
        : card.board === "japan_value"
          ? (card.japanScore ?? 0) + 100
          : 0;
    return expiredPenalty + score - card.amounts.listingPrice.amount! / 1_000_000;
  };

  for (const card of cards) {
    const existing = bestByUnit.get(card.physicalUnitGroupId);
    if (!existing) {
      bestByUnit.set(card.physicalUnitGroupId, card);
    } else {
      droppedDuplicateListingCount += 1;
      if (rankValue(card) > rankValue(existing)) {
        bestByUnit.set(card.physicalUnitGroupId, card);
      }
    }
  }

  const deduped = [...bestByUnit.values()];
  const expiredCards = deduped.filter((c) => c.isExpired);
  const liveCards = deduped.filter((c) => !c.isExpired);

  const japanValueBoard = liveCards
    .filter((c) => c.board === "japan_value")
    .sort((a, b) => (b.japanScore ?? 0) - (a.japanScore ?? 0))
    .slice(0, topLimit);

  const resaleCandidateBoard = liveCards
    .filter((c) => c.board === "resale_candidate")
    .sort((a, b) => (b.resaleScore ?? 0) - (a.resaleScore ?? 0))
    .slice(0, topLimit);

  const needsFactsQueue = liveCards
    .filter((c) => c.board === "needs_facts")
    .sort((a, b) => {
      if (a.isUrgent !== b.isUrgent) return a.isUrgent ? -1 : 1;
      return b.keyQuestions.length - a.keyQuestions.length;
    })
    .slice(0, topLimit);

  return {
    asOf,
    shadowOnly: switches.shadowMode,
    aiMode: switches.aiEgressDisabled ? "local_only" : "ai_assisted",
    dedupedPhysicalUnitCount: deduped.length,
    droppedDuplicateListingCount,
    expiredExcludedCount: expiredCards.length,
    japanValueBoard,
    resaleCandidateBoard,
    needsFactsQueue,
    expiredCards: options.includeExpired ? expiredCards : [],
  };
}

// --- Deduplicated Alert Engine (Physical Unit + Daily Cap = 6 + Urgent Tag) ---

export interface SentAlertRecord {
  physicalUnitGroupId: string;
  itemId: string;
  priceFingerprint: string;
  factsFingerprint: string;
  sentAt: string;
  isUrgent: boolean;
}

export interface AlertDeliveryEvaluation {
  dateKeyUtc: string;
  dailyLimit: number;
  alreadySentTodayCount: number;
  deliverable: Array<{
    itemId: string;
    physicalUnitGroupId: string;
    board: DecisionBoardKind;
    isUrgent: boolean;
    reason: "new_candidate" | "price_changed" | "facts_changed" | "urgent_ending";
  }>;
  suppressed: Array<{
    itemId: string;
    physicalUnitGroupId: string;
    reason:
      | "expired"
      | "already_claimed"
      | "duplicate_unchanged_unit"
      | "daily_limit_reached"
      | "skipped_or_handled";
  }>;
}

export function evaluateDecisionAlerts(
  cards: readonly DecisionCard[],
  history: readonly SentAlertRecord[],
  options: {
    now?: Date;
    dailyLimit?: number;
  } = {},
): AlertDeliveryEvaluation {
  const now = options.now ?? new Date();
  const dailyLimit = options.dailyLimit ?? 6;
  const dateKeyUtc = now.toISOString().slice(0, 10);

  const latestByUnit = new Map<string, SentAlertRecord>();
  let alreadySentTodayCount = 0;
  for (const record of history) {
    if (record.sentAt.slice(0, 10) === dateKeyUtc) {
      alreadySentTodayCount += 1;
    }
    const prev = latestByUnit.get(record.physicalUnitGroupId);
    if (!prev || record.sentAt > prev.sentAt) {
      latestByUnit.set(record.physicalUnitGroupId, record);
    }
  }

  // Dedupe incoming batch by physicalUnitGroupId, urgent first then score
  const sorted = [...cards].sort((a, b) => {
    if (a.isUrgent !== b.isUrgent) return a.isUrgent ? -1 : 1;
    const scoreA = a.resaleScore ?? a.japanScore ?? 0;
    const scoreB = b.resaleScore ?? b.japanScore ?? 0;
    return scoreB - scoreA;
  });

  const deliverable: AlertDeliveryEvaluation["deliverable"] = [];
  const suppressed: AlertDeliveryEvaluation["suppressed"] = [];
  const seenUnitsInBatch = new Set<string>();
  let remainingBudget = Math.max(0, dailyLimit - alreadySentTodayCount);

  for (const card of sorted) {
    if (card.isExpired) {
      suppressed.push({
        itemId: card.itemId,
        physicalUnitGroupId: card.physicalUnitGroupId,
        reason: "expired",
      });
      continue;
    }
    if (card.status === "skipped" || card.status === "handled") {
      suppressed.push({
        itemId: card.itemId,
        physicalUnitGroupId: card.physicalUnitGroupId,
        reason: "skipped_or_handled",
      });
      continue;
    }
    if (card.claim?.status === "active") {
      suppressed.push({
        itemId: card.itemId,
        physicalUnitGroupId: card.physicalUnitGroupId,
        reason: "already_claimed",
      });
      continue;
    }
    if (seenUnitsInBatch.has(card.physicalUnitGroupId)) {
      suppressed.push({
        itemId: card.itemId,
        physicalUnitGroupId: card.physicalUnitGroupId,
        reason: "duplicate_unchanged_unit",
      });
      continue;
    }
    seenUnitsInBatch.add(card.physicalUnitGroupId);

    const prev = latestByUnit.get(card.physicalUnitGroupId);
    let deliverReason:
      | "new_candidate"
      | "price_changed"
      | "facts_changed"
      | "urgent_ending"
      | null = null;
    if (!prev) {
      deliverReason = card.isUrgent ? "urgent_ending" : "new_candidate";
    } else if (prev.priceFingerprint !== card.priceFingerprint) {
      deliverReason = "price_changed";
    } else if (prev.factsFingerprint !== card.factsFingerprint) {
      deliverReason = "facts_changed";
    } else {
      suppressed.push({
        itemId: card.itemId,
        physicalUnitGroupId: card.physicalUnitGroupId,
        reason: "duplicate_unchanged_unit",
      });
      continue;
    }

    if (remainingBudget <= 0) {
      suppressed.push({
        itemId: card.itemId,
        physicalUnitGroupId: card.physicalUnitGroupId,
        reason: "daily_limit_reached",
      });
      continue;
    }

    remainingBudget -= 1;
    deliverable.push({
      itemId: card.itemId,
      physicalUnitGroupId: card.physicalUnitGroupId,
      board: card.board,
      isUrgent: card.isUrgent,
      reason: deliverReason,
    });
  }

  return {
    dateKeyUtc,
    dailyLimit,
    alreadySentTodayCount,
    deliverable,
    suppressed,
  };
}

// --- Draft-Only Inquiry Script Builder (Zero Auto-Send / Zero Purchase) ---

export interface InquiryDraftInput {
  itemId: string;
  titleRaw: string;
  descriptionRaw?: string | null;
  conditionRaw?: string | null;
  shippingFee?: number | null;
  shippingStatus?: string | null;
  imageCount?: number | null;
  sourceKey?: string | null;
  includeCombineShipping?: boolean;
  /** Strictly local-only placeholder inserted locally after template generation. */
  localTargetPriceYen?: number | null;
}

export interface InquiryDraftResult {
  mode: "draft_only";
  autoSendAllowed: false;
  sellerEndpointCalled: false;
  purchaseEndpointCalled: false;
  aiUsed: false;
  draftJa: string;
  explanationZh: string;
  questionsAsked: string[];
  skippedAnsweredQuestions: string[];
  localPrivateNotes: string[];
}

export function buildLocalInquiryDraft(
  input: InquiryDraftInput,
): InquiryDraftResult {
  const extraction = extractStructuredProductFacts({
    id: input.itemId,
    titleRaw: input.titleRaw,
    descriptionRaw: input.descriptionRaw,
    conditionRaw: input.conditionRaw,
    shippingFee: input.shippingFee,
    shippingStatus: input.shippingStatus,
    imageCount: input.imageCount,
    sourceKey: input.sourceKey,
  });
  const allQuestions = deriveDecisionKeyQuestions({
    extraction,
    chinaSourceEnabled: false,
    hasChinaReference: false,
  });

  const sellerQuestions = allQuestions.filter(
    (q) => !q.alreadyAnswered && q.questionJa !== null,
  );
  const skippedAnsweredQuestions = allQuestions
    .filter((q) => q.alreadyAnswered)
    .map((q) => `${q.field}: ${q.answerEvidence ?? q.questionZh}`);

  // Prioritize up to 2 highest-impact unanswered questions so we don't spam seller
  const priorityOrder = [
    "main_body",
    "accessories",
    "functionality",
    "shipping",
    "photos",
  ];
  const chosen = [...sellerQuestions]
    .sort(
      (a, b) =>
        priorityOrder.indexOf(a.field) - priorityOrder.indexOf(b.field),
    )
    .slice(0, 2);

  const jaLines: string[] = [
    "コメント失礼いたします。購入を検討しております。",
  ];
  const zhLines: string[] = [];

  for (const q of chosen) {
    if (q.questionJa) jaLines.push(q.questionJa);
    zhLines.push(q.questionZh);
  }

  if (input.includeCombineShipping) {
    jaLines.push(
      "他にも出品されている商品とまとめて購入した場合、同梱発送は可能でしょうか。",
    );
    zhLines.push("询问若与其他商品合购是否支持同捆发货");
  }

  const localPrivateNotes: string[] = [];
  if (
    typeof input.localTargetPriceYen === "number" &&
    Number.isFinite(input.localTargetPriceYen) &&
    input.localTargetPriceYen > 0
  ) {
    const rounded = Math.round(input.localTargetPriceYen);
    jaLines.push(
      `もし可能でしたら、${rounded.toLocaleString("ja-JP")}円でお譲りいただくことは難しいでしょうか。`,
    );
    zhLines.push(`本地填入目标价：¥${rounded.toLocaleString("ja-JP")}（仅本地生成，未外发）`);
    localPrivateNotes.push(
      `本地目标价 ¥${rounded.toLocaleString("ja-JP")} 已在本地模板拼接，绝不外发 AI 或自动发送给卖家`,
    );
  }

  if (chosen.length === 0 && !input.includeCombineShipping && !input.localTargetPriceYen) {
    jaLines.push("商品の状態について念のため確認させてください。発送予定日はいつ頃になりますでしょうか。");
    zhLines.push("关键事实已齐备，仅礼貌确认预计发货时间");
  }

  jaLines.push("お手数ですが、ご確認のほどよろしくお願いいたします。");

  return {
    mode: "draft_only",
    autoSendAllowed: false,
    sellerEndpointCalled: false,
    purchaseEndpointCalled: false,
    aiUsed: false,
    draftJa: jaLines.join("\n"),
    explanationZh: zhLines.join("；"),
    questionsAsked: chosen.map((q) => q.field),
    skippedAnsweredQuestions,
    localPrivateNotes,
  };
}

// --- Public vs Private Cache Isolation Contract ---

const FORBIDDEN_PUBLIC_CACHE_KEYS = [
  "privateOverlay",
  "targetContributionJpy",
  "partnerAdvanceRatio",
  "conservativeContribution",
  "maxAcceptableItemPrice",
  "stressContribution",
  "pickupTravelJpy",
  "privateNote",
  "purchaseCost",
  "payer",
];

export function stripPrivateFieldsForPublicCache(
  card: DecisionCard,
): Omit<DecisionCard, "privateOverlay"> {
  const { privateOverlay: _omitted, ...publicCard } = card;
  return publicCard;
}

export function assertPublicCachePayloadClean(payload: unknown): void {
  const serialized = JSON.stringify(payload);
  for (const forbidden of FORBIDDEN_PUBLIC_CACHE_KEYS) {
    if (serialized.includes(`"${forbidden}"`)) {
      throw new Error(
        `PUBLIC_CACHE_PRIVACY_VIOLATION: private field "${forbidden}" cannot enter shared public cache`,
      );
    }
  }
}
