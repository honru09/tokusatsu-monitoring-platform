import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import {
  assertPublicCachePayloadClean,
  buildDecisionCard,
  buildDualDecisionBoards,
  classifyPriceAndSaleEvent,
  decisionCardSwitchesFromEnv,
  evaluateClaimAttempt,
  evaluateComparableMarket,
  evaluateDecisionAlerts,
  evaluateLocalResaleCostScenario,
  evaluateRevokeClaim,
  extractStoredDecisionCardState,
  FACT_CORRECTION_CODES,
  marketValuationSwitchesFromEnv,
  PERSONAL_PREFERENCE_CODES,
  stripPrivateFieldsForPublicCache,
  type ComparableObservation,
  type DecisionBoardKind,
  type DecisionCard,
  type DecisionCardStatus,
  type DecisionFeedbackCode,
  type DualDecisionBoardsResult,
  type PerUserDecisionFeedback,
  type PriceEventAuditRecord,
  type SentAlertRecord,
  type StoredDecisionCardState,
} from "@tokusatsu/shared";
import { PrismaService } from "../prisma.service.js";
import { NegotiationScriptService } from "./negotiation-script.service.js";
import type {
  ClaimDecisionCardDto,
  DecisionCardFeedbackDto,
  DecisionCardInquiryDraftDto,
  DecisionCardStatusDto,
  EvaluateDecisionAlertsDto,
  RecordTelemetryEventsDto,
  RevokeDecisionClaimDto,
  SavePrivateCostOverlayDto,
} from "./collaboration.dto.js";

export type RecommendationTelemetryRow = {
  eventType: string;
  surface: string;
  board: string | null;
  itemId: string | null;
  physicalUnitGroupId: string | null;
  accountId: string | null;
  rejectReason: string | null;
  reviewDurationMs: number | null;
  searchExperimentId: string | null;
  rankPosition: number | null;
  createdAt: Date;
};

export type RecommendationTelemetryBaseline = {
  windowDays: number;
  since: string;
  until: string;
  surface: string | null;
  searchExperimentId: string | null;
  impressions: number;
  uniqueImpressedItems: number;
  clicks: number;
  uniqueClickedItems: number;
  ctr: number | null;
  rejects: number;
  rejectRate: number | null;
  rejectReasonBreakdown: Record<string, number>;
  reviewCompletions: number;
  reviewDurationMs: {
    count: number;
    avgMs: number | null;
    p50Ms: number | null;
    p95Ms: number | null;
  };
  recommendationHitRate: number | null;
  byBoard: Record<
    string,
    {
      impressions: number;
      clicks: number;
      rejects: number;
      reviewCompletions: number;
      ctr: number | null;
      rejectRate: number | null;
    }
  >;
  searchGainByExperiment: Array<{
    experimentId: string;
    impressions: number;
    uniqueImpressedItems: number;
    clicks: number;
    uniqueClickedItems: number;
    rejects: number;
    reviewCompletions: number;
    ctr: number | null;
    rejectRate: number | null;
    avgReviewDurationMs: number | null;
  }>;
};

function computePercentile(sorted: readonly number[], ratio: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(sorted.length * ratio) - 1),
  );
  return sorted[idx]!;
}

export function computeRecommendationTelemetryBaseline(
  rows: readonly RecommendationTelemetryRow[],
  options: {
    windowDays: number;
    since: Date;
    until: Date;
    surface?: string | null;
    searchExperimentId?: string | null;
  },
): RecommendationTelemetryBaseline {
  let impressions = 0;
  let clicks = 0;
  let rejects = 0;
  let reviewCompletions = 0;
  const uniqueImpressed = new Set<string>();
  const uniqueClicked = new Set<string>();
  const uniqueHit = new Set<string>();
  const rejectReasonBreakdown: Record<string, number> = {};
  const reviewDurations: number[] = [];

  const boardMap = new Map<
    string,
    { impressions: number; clicks: number; rejects: number; reviewCompletions: number }
  >();
  const expMap = new Map<
    string,
    {
      impressions: number;
      uniqueImpressed: Set<string>;
      clicks: number;
      uniqueClicked: Set<string>;
      rejects: number;
      reviewCompletions: number;
      durations: number[];
    }
  >();

  for (const row of rows) {
    const boardKey = row.board || "unspecified";
    const boardEntry = boardMap.get(boardKey) ?? {
      impressions: 0,
      clicks: 0,
      rejects: 0,
      reviewCompletions: 0,
    };
    const itemKey = row.physicalUnitGroupId || row.itemId;

    if (row.eventType === "impression") {
      impressions += 1;
      boardEntry.impressions += 1;
      if (itemKey) uniqueImpressed.add(itemKey);
    } else if (row.eventType === "click") {
      clicks += 1;
      boardEntry.clicks += 1;
      if (itemKey) {
        uniqueClicked.add(itemKey);
        uniqueHit.add(itemKey);
      }
    } else if (row.eventType === "reject") {
      rejects += 1;
      boardEntry.rejects += 1;
      const reason = (row.rejectReason || "unspecified").trim() || "unspecified";
      rejectReasonBreakdown[reason] = (rejectReasonBreakdown[reason] ?? 0) + 1;
    } else if (row.eventType === "review_complete") {
      reviewCompletions += 1;
      boardEntry.reviewCompletions += 1;
      if (
        typeof row.reviewDurationMs === "number" &&
        Number.isFinite(row.reviewDurationMs) &&
        row.reviewDurationMs >= 0
      ) {
        reviewDurations.push(Math.round(row.reviewDurationMs));
      }
      if (itemKey && !row.rejectReason) {
        uniqueHit.add(itemKey);
      }
    }
    boardMap.set(boardKey, boardEntry);

    if (row.searchExperimentId) {
      const exp = expMap.get(row.searchExperimentId) ?? {
        impressions: 0,
        uniqueImpressed: new Set<string>(),
        clicks: 0,
        uniqueClicked: new Set<string>(),
        rejects: 0,
        reviewCompletions: 0,
        durations: [],
      };
      if (row.eventType === "impression") {
        exp.impressions += 1;
        if (itemKey) exp.uniqueImpressed.add(itemKey);
      } else if (row.eventType === "click") {
        exp.clicks += 1;
        if (itemKey) exp.uniqueClicked.add(itemKey);
      } else if (row.eventType === "reject") {
        exp.rejects += 1;
      } else if (row.eventType === "review_complete") {
        exp.reviewCompletions += 1;
        if (
          typeof row.reviewDurationMs === "number" &&
          Number.isFinite(row.reviewDurationMs) &&
          row.reviewDurationMs >= 0
        ) {
          exp.durations.push(Math.round(row.reviewDurationMs));
        }
      }
      expMap.set(row.searchExperimentId, exp);
    }
  }

  reviewDurations.sort((a, b) => a - b);
  const avgDuration =
    reviewDurations.length > 0
      ? Math.round(
          reviewDurations.reduce((sum, v) => sum + v, 0) / reviewDurations.length,
        )
      : null;

  const byBoard = Object.fromEntries(
    [...boardMap.entries()].map(([board, entry]) => [
      board,
      {
        ...entry,
        ctr:
          entry.impressions > 0
            ? Number((entry.clicks / entry.impressions).toFixed(4))
            : null,
        rejectRate:
          entry.impressions > 0
            ? Number((entry.rejects / entry.impressions).toFixed(4))
            : null,
      },
    ]),
  );

  const searchGainByExperiment = [...expMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([experimentId, exp]) => ({
      experimentId,
      impressions: exp.impressions,
      uniqueImpressedItems: exp.uniqueImpressed.size,
      clicks: exp.clicks,
      uniqueClickedItems: exp.uniqueClicked.size,
      rejects: exp.rejects,
      reviewCompletions: exp.reviewCompletions,
      ctr:
        exp.impressions > 0
          ? Number((exp.clicks / exp.impressions).toFixed(4))
          : null,
      rejectRate:
        exp.impressions > 0
          ? Number((exp.rejects / exp.impressions).toFixed(4))
          : null,
      avgReviewDurationMs:
        exp.durations.length > 0
          ? Math.round(
              exp.durations.reduce((s, v) => s + v, 0) / exp.durations.length,
            )
          : null,
    }));

  const denomItems = uniqueImpressed.size > 0 ? uniqueImpressed.size : impressions;

  return {
    windowDays: options.windowDays,
    since: options.since.toISOString(),
    until: options.until.toISOString(),
    surface: options.surface ?? null,
    searchExperimentId: options.searchExperimentId ?? null,
    impressions,
    uniqueImpressedItems: uniqueImpressed.size,
    clicks,
    uniqueClickedItems: uniqueClicked.size,
    ctr: impressions > 0 ? Number((clicks / impressions).toFixed(4)) : null,
    rejects,
    rejectRate:
      impressions > 0 ? Number((rejects / impressions).toFixed(4)) : null,
    rejectReasonBreakdown,
    reviewCompletions,
    reviewDurationMs: {
      count: reviewDurations.length,
      avgMs: avgDuration,
      p50Ms: computePercentile(reviewDurations, 0.5),
      p95Ms: computePercentile(reviewDurations, 0.95),
    },
    recommendationHitRate:
      denomItems > 0 ? Number((uniqueHit.size / denomItems).toFixed(4)) : null,
    byBoard,
    searchGainByExperiment,
  };
}

type PublicBoardCacheEntry = {
  cachedAtMs: number;
  versionKey: string;
  publicCards: Array<Omit<DecisionCard, "privateOverlay">>;
};

type PrivateCostOverlayInput = {
  targetContributionJpy?: number | null;
  partnerAdvanceRatio?: number | null;
  chinaPlatformFeeRate?: number | null;
  chinaFulfillmentCny?: number | null;
  internationalShippingJpy?: number | null;
  pickupTravelJpy?: number | null;
  packagingJpy?: number | null;
  taxAndReserveJpy?: number | null;
  updatedAt: string;
};

const PUBLIC_CACHE_TTL_MS = 15_000;

@Injectable()
export class DecisionCardService {
  /** Shared cache strictly limited to public sanitized card payloads (NEVER private costs). */
  private readonly publicBoardCache = new Map<string, PublicBoardCacheEntry>();

  /** Strictly per-account isolated private cost inputs; NEVER merged into publicBoardCache. */
  private readonly privateCostStore = new Map<string, PrivateCostOverlayInput>();

  /** Per-item in-process mutex to serialize concurrent claim races cleanly. */
  private readonly itemLocks = new Map<string, Promise<unknown>>();

  /** In-memory sent alert log per UTC day for deduplication & daily 6-alert cap. */
  private readonly alertHistory: SentAlertRecord[] = [];

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly negotiationScript?: NegotiationScriptService,
  ) {}

  /** Exposes read-only snapshot of public cache keys & entries for privacy-isolation tests. */
  inspectPublicCacheForAudit(): {
    entryCount: number;
    entries: Array<{ key: string; cardCount: number; cards: unknown[] }>;
  } {
    const entries = [...this.publicBoardCache.entries()].map(([key, value]) => ({
      key,
      cardCount: value.publicCards.length,
      cards: value.publicCards,
    }));
    return { entryCount: entries.length, entries };
  }

  private async withItemLock<T>(itemId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.itemLocks.get(itemId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => gate);
    this.itemLocks.set(itemId, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.itemLocks.get(itemId) === chained) {
        this.itemLocks.delete(itemId);
      }
    }
  }

  private privateKey(accountId: string, itemId: string): string {
    return `${accountId}::${itemId}`;
  }

  private invalidatePublicCache(): void {
    this.publicBoardCache.clear();
  }

  private async resolveAccount(accountId: string): Promise<{
    id: string;
    displayName: string;
  }> {
    const account = await this.prisma.managerAccount.findUnique({
      where: { id: accountId },
      select: { id: true, displayName: true, active: true },
    });
    if (!account || !account.active) {
      throw new NotFoundException(`Manager account ${accountId} not found`);
    }
    return { id: account.id, displayName: account.displayName };
  }

  private mergeEvidence(
    current: unknown,
    state: StoredDecisionCardState,
  ): Record<string, unknown> {
    const base =
      current && typeof current === "object" && !Array.isArray(current)
        ? (current as Record<string, unknown>)
        : {};
    return {
      ...base,
      __decisionCard: state,
    };
  }

  private isItemExpired(
    item: {
      status: string;
      listingType?: string | null;
      auctionEndAt?: Date | null;
      deletedAt?: Date | null;
      archivedAt?: Date | null;
    },
    now: Date,
  ): { expired: boolean; reason: string | null } {
    if (item.deletedAt) return { expired: true, reason: "商品已删除" };
    if (item.archivedAt) return { expired: true, reason: "商品已归档" };
    if (
      item.status === "sold" ||
      item.status === "ended" ||
      item.status === "reserved"
    ) {
      return { expired: true, reason: `商品状态为 ${item.status}` };
    }
    if (
      item.listingType === "auction" &&
      item.auctionEndAt &&
      item.auctionEndAt.getTime() <= now.getTime()
    ) {
      return { expired: true, reason: "拍卖已结束" };
    }
    return { expired: false, reason: null };
  }

  async savePrivateCostOverlay(
    itemId: string,
    body: SavePrivateCostOverlayDto,
  ): Promise<{
    saved: true;
    localOnly: true;
    neverShareCache: true;
    accountId: string;
    itemId: string;
  }> {
    await this.resolveAccount(body.accountId);
    // Strictly stored in per-account private store; NEVER written to publicBoardCache or AiCache.
    this.privateCostStore.set(this.privateKey(body.accountId, itemId), {
      targetContributionJpy: body.targetContributionJpy ?? null,
      partnerAdvanceRatio: body.partnerAdvanceRatio ?? null,
      chinaPlatformFeeRate: body.chinaPlatformFeeRate ?? null,
      chinaFulfillmentCny: body.chinaFulfillmentCny ?? null,
      internationalShippingJpy: body.internationalShippingJpy ?? null,
      pickupTravelJpy: body.pickupTravelJpy ?? null,
      packagingJpy: body.packagingJpy ?? null,
      taxAndReserveJpy: body.taxAndReserveJpy ?? null,
      updatedAt: new Date().toISOString(),
    });
    return {
      saved: true,
      localOnly: true,
      neverShareCache: true,
      accountId: body.accountId,
      itemId,
    };
  }

  async listDecisionBoards(params: {
    accountId: string;
    board?: DecisionBoardKind | "all";
    includeExpired?: boolean;
    asOf?: string;
    limit?: number;
  }): Promise<
    DualDecisionBoardsResult & {
      switches: ReturnType<typeof decisionCardSwitchesFromEnv>;
      cacheIsolation: {
        publicCacheEntries: number;
        privateOverlayAppliedForAccount: string;
      };
    }
  > {
    const switches = decisionCardSwitchesFromEnv();
    const marketSwitches = marketValuationSwitchesFromEnv();
    const now = params.asOf ? new Date(params.asOf) : new Date();
    const safeNow = Number.isNaN(now.getTime()) ? new Date() : now;

    if (!switches.enabled) {
      return {
        asOf: safeNow.toISOString(),
        shadowOnly: switches.shadowMode,
        aiMode: switches.aiEgressDisabled ? "local_only" : "ai_assisted",
        dedupedPhysicalUnitCount: 0,
        droppedDuplicateListingCount: 0,
        expiredExcludedCount: 0,
        japanValueBoard: [],
        resaleCandidateBoard: [],
        needsFactsQueue: [],
        expiredCards: [],
        switches,
        cacheIsolation: {
          publicCacheEntries: this.publicBoardCache.size,
          privateOverlayAppliedForAccount: params.accountId,
        },
      };
    }

    const cacheKey = `public:${Boolean(params.includeExpired)}:${marketSwitches.chinaSourceEnabled}`;
    const cached = this.publicBoardCache.get(cacheKey);
    let publicCards: Array<Omit<DecisionCard, "privateOverlay">>;
    const rawItemsById = new Map<
      string,
      {
        priceCurrent: number;
        shippingFee: number | null;
        chinaRefCny: number | null;
        chinaTier: "E1" | "E2" | "E3";
      }
    >();

    if (
      cached &&
      !params.asOf &&
      Date.now() - cached.cachedAtMs < PUBLIC_CACHE_TTL_MS
    ) {
      publicCards = cached.publicCards;
    } else {
      const items = await this.prisma.item.findMany({
        where: {
          deletedAt: null,
          ignored: false,
          ...(params.includeExpired ? {} : { archivedAt: null }),
        },
        include: {
          source: { select: { key: true, displayName: true } },
          product: {
            include: {
              marketComparisons: {
                where: { status: "ready" },
                orderBy: { observedAt: "desc" },
                take: 1,
              },
            },
          },
        },
        orderBy: [{ detectedAt: "desc" }, { id: "asc" }],
        take: 120,
      });

      const productIds = [
        ...new Set(
          items
            .map((i) => i.productId)
            .filter((id): id is string => typeof id === "string" && id.length > 0),
        ),
      ];
      const peerRows =
        productIds.length > 0
          ? await this.prisma.item.findMany({
              where: {
                productId: { in: productIds },
                deletedAt: null,
              },
              include: {
                source: { select: { key: true, displayName: true } },
              },
              take: 600,
            })
          : [];

      const peersByProduct = new Map<string, ComparableObservation[]>();
      for (const peer of peerRows) {
        if (!peer.productId) continue;
        const root =
          peer.extractionEvidence &&
          typeof peer.extractionEvidence === "object" &&
          !Array.isArray(peer.extractionEvidence)
            ? (peer.extractionEvidence as Record<string, unknown>)
            : {};
        const storedAudit =
          root.__priceEventAudit &&
          typeof root.__priceEventAudit === "object" &&
          !Array.isArray(root.__priceEventAudit)
            ? (root.__priceEventAudit as PriceEventAuditRecord)
            : null;
        const sourceData =
          peer.sourceData &&
          typeof peer.sourceData === "object" &&
          !Array.isArray(peer.sourceData)
            ? (peer.sourceData as Record<string, unknown>)
            : {};
        const audit =
          storedAudit ??
          classifyPriceAndSaleEvent({
            itemId: peer.id,
            productId: peer.productId,
            sourceKey: peer.source?.key ?? "unknown",
            status: peer.status,
            listingType: peer.listingType,
            priceCurrent: peer.priceCurrent,
            shippingFee: peer.shippingFee,
            priceTotalEst: peer.priceTotalEst,
            winningBidPrice:
              peer.listingType === "auction" &&
              (peer.bidCount ?? 0) > 0 &&
              (peer.status === "sold" || peer.status === "ended")
                ? peer.priceCurrent
                : null,
            bidCount: peer.bidCount,
            detectedAt: peer.detectedAt,
            auctionEndAt: peer.auctionEndAt,
            shippingStatus:
              typeof sourceData.shippingStatus === "string"
                ? sourceData.shippingStatus
                : null,
          });
        const list = peersByProduct.get(peer.productId) ?? [];
        list.push({
          id: peer.id,
          productId: peer.productId,
          sourceKey: peer.source?.key ?? "unknown",
          sourceItemId: peer.sourceItemId,
          titleRaw: peer.titleRaw,
          priceCurrent: peer.priceCurrent,
          shippingFee: peer.shippingFee,
          conditionGrade: peer.conditionGrade,
          audit,
          extractionEvidence: peer.extractionEvidence,
        });
        peersByProduct.set(peer.productId, list);
      }

      const builtPublic: Array<Omit<DecisionCard, "privateOverlay">> = [];
      for (const item of items) {
        const peers = item.productId
          ? (peersByProduct.get(item.productId) ?? [])
          : [];
        const valuation =
          peers.length > 0
            ? evaluateComparableMarket(
                {
                  itemId: item.id,
                  productId: item.productId,
                  sourceKey: item.source?.key ?? "unknown",
                  sourceItemId: item.sourceItemId,
                  listingType: item.listingType,
                  priceCurrent: item.priceCurrent,
                  shippingFee: item.shippingFee,
                  conditionGrade: item.conditionGrade,
                  extractionEvidence: item.extractionEvidence,
                },
                peers,
                { asOf: safeNow, shadowOnly: switches.shadowMode },
              )
            : null;

        const readyComp = item.product?.marketComparisons?.[0] ?? null;
        const chinaRefCny =
          readyComp && readyComp.referencePriceCny != null
            ? Number(readyComp.referencePriceCny)
            : null;
        rawItemsById.set(item.id, {
          priceCurrent: item.priceCurrent,
          shippingFee: item.shippingFee,
          chinaRefCny,
          chinaTier: "E3",
        });

        const itemSourceData =
          item.sourceData &&
          typeof item.sourceData === "object" &&
          !Array.isArray(item.sourceData)
            ? (item.sourceData as Record<string, unknown>)
            : {};
        const card = buildDecisionCard({
          itemId: item.id,
          titleRaw: item.titleRaw,
          titleZh: item.titleZh,
          descriptionRaw: item.descriptionRaw,
          conditionRaw: item.conditionRaw,
          sourceKey: item.source?.key ?? "unknown",
          sourceName: item.source?.displayName ?? item.source?.key ?? "unknown",
          sourceUrl: item.sourceUrl,
          priceCurrent: item.priceCurrent,
          shippingFee: item.shippingFee,
          shippingStatus:
            typeof itemSourceData.shippingStatus === "string"
              ? itemSourceData.shippingStatus
              : null,
          imageCount: item.imageCount,
          status: item.status,
          listingType: item.listingType,
          auctionEndAt: item.auctionEndAt,
          updatedAt: item.updatedAt,
          extractionEvidence: item.extractionEvidence,
          comparableValuation: valuation,
          chinaSourceEnabled: marketSwitches.chinaSourceEnabled,
          chinaReference:
            marketSwitches.chinaSourceEnabled && chinaRefCny != null
              ? {
                  priceCny: chinaRefCny,
                  evidenceTier: "E3",
                  sampleCount: readyComp?.matchedCount ?? null,
                  observedAt: readyComp?.observedAt?.toISOString() ?? null,
                  sourceDetail: "授权中国在售比价（仅情景试算）",
                }
              : null,
          switches,
          now: safeNow,
        });

        const safePublic = stripPrivateFieldsForPublicCache(card);
        assertPublicCachePayloadClean(safePublic);
        builtPublic.push(safePublic);
      }

      if (!params.asOf) {
        this.publicBoardCache.set(cacheKey, {
          cachedAtMs: Date.now(),
          versionKey: cacheKey,
          publicCards: builtPublic,
        });
      }
      publicCards = builtPublic;
    }

    // Apply per-account strictly-local private cost overlays AFTER public cache retrieval
    const exchangeRateRow = await this.prisma.exchangeRate
      .findUnique({ where: { pair: "CNY_JPY" } })
      .catch(() => null);
    const hydratedCards: DecisionCard[] = publicCards.map((pub) => {
      const priv = this.privateCostStore.get(
        this.privateKey(params.accountId, pub.itemId),
      );
      if (!priv) return { ...pub };
      const rawRef = rawItemsById.get(pub.itemId);
      const chinaRefCny =
        pub.amounts.chinaReference?.amount ?? rawRef?.chinaRefCny ?? null;
      const scenario = evaluateLocalResaleCostScenario({
        chinaSourceEnabled: marketSwitches.chinaSourceEnabled,
        chinaReferencePriceCny: chinaRefCny,
        chinaEvidenceTier:
          pub.amounts.chinaReference?.evidenceTier === "E1"
            ? "E1"
            : pub.amounts.chinaReference?.evidenceTier === "E2"
              ? "E2"
              : "E3",
        chinaObservedAt: pub.amounts.chinaReference?.observedAt ?? safeNow,
        platformFeeRate: priv.chinaPlatformFeeRate,
        chinaFulfillmentCny: priv.chinaFulfillmentCny,
        exchangeRate: exchangeRateRow
          ? {
              pair: "CNY_JPY",
              rate: Number(exchangeRateRow.rate),
              fetchedAt: exchangeRateRow.fetchedAt,
            }
          : null,
        japanItemPriceJpy: pub.amounts.listingPrice.amount ?? 0,
        japanPriceIncludesShipping:
          pub.amounts.shippingFee.feeBasis === "seller_included",
        buyerJapanShippingJpy: pub.amounts.shippingFee.amount,
        pickupTravelCostJpy: priv.pickupTravelJpy,
        allocatedPackagingAndIntlShippingJpy:
          priv.internationalShippingJpy != null
            ? priv.internationalShippingJpy + (priv.packagingJpy ?? 0)
            : null,
        taxesPaymentAndReturnReserveJpy: priv.taxAndReserveJpy,
        targetMinContributionJpy: priv.targetContributionJpy,
        asOf: safeNow,
      });

      return {
        ...pub,
        privateOverlay: {
          accountId: params.accountId,
          localOnly: true,
          neverShareCache: true,
          targetContributionJpy: priv.targetContributionJpy ?? null,
          partnerAdvanceRatio: priv.partnerAdvanceRatio ?? null,
          conservativeContribution:
            scenario.base.conservativeContributionJpy != null
              ? {
                  amount: scenario.base.conservativeContributionJpy,
                  currency: "JPY",
                  label: "本地保守贡献额",
                  source: "local_cost_formula",
                  sourceDetail: "仅个人私有试算，未入共享缓存",
                  evidenceTier: "local_input",
                  feeBasis: "local_total",
                  isSimulationOnly:
                    scenario.scenarioKind === "listing_simulation_only",
                }
              : null,
          maxAcceptableItemPrice:
            scenario.base.maxAcceptableJapanItemPriceJpy != null
              ? {
                  amount: scenario.base.maxAcceptableJapanItemPriceJpy,
                  currency: "JPY",
                  label: "本地最高可接受商品价",
                  source: "local_cost_formula",
                  sourceDetail: "按个人目标贡献额反算",
                  evidenceTier: "local_input",
                  feeBasis: "local_total",
                  isSimulationOnly:
                    scenario.scenarioKind === "listing_simulation_only",
                }
              : null,
          stressContribution:
            scenario.stress.contributionJpy != null
              ? {
                  amount: scenario.stress.contributionJpy,
                  currency: "JPY",
                  label: "联合压力情景贡献额",
                  source: "local_stress_scenario",
                  sourceDetail: "售价-15% · 汇率-5% · 国际运费+20%",
                  evidenceTier: "local_input",
                  feeBasis: "local_total",
                  isSimulationOnly: true,
                }
              : null,
          scenarioStatus: scenario.status,
          profitClaimAllowed: scenario.profitClaimAllowed,
          missingPrivateFacts: scenario.missingFacts,
        },
      };
    });

    const boards = buildDualDecisionBoards(hydratedCards, {
      topLimit: params.limit ?? switches.boardTopLimit,
      includeExpired: Boolean(params.includeExpired),
      asOf: safeNow,
      switches,
    });

    const filterBoard = params.board && params.board !== "all" ? params.board : null;
    return {
      ...boards,
      japanValueBoard:
        !filterBoard || filterBoard === "japan_value"
          ? boards.japanValueBoard
          : [],
      resaleCandidateBoard:
        !filterBoard || filterBoard === "resale_candidate"
          ? boards.resaleCandidateBoard
          : [],
      needsFactsQueue:
        !filterBoard || filterBoard === "needs_facts"
          ? boards.needsFactsQueue
          : [],
      switches,
      cacheIsolation: {
        publicCacheEntries: this.publicBoardCache.size,
        privateOverlayAppliedForAccount: params.accountId,
      },
    };
  }

  async claimCard(itemId: string, body: ClaimDecisionCardDto) {
    return this.withItemLock(itemId, async () => {
      const switches = decisionCardSwitchesFromEnv();
      const account = await this.resolveAccount(body.accountId);
      const item = await this.prisma.item.findUnique({
        where: { id: itemId },
        select: {
          id: true,
          status: true,
          listingType: true,
          auctionEndAt: true,
          deletedAt: true,
          archivedAt: true,
          extractionEvidence: true,
        },
      });
      if (!item) throw new NotFoundException(`Item ${itemId} not found`);

      const now = new Date();
      const expiry = this.isItemExpired(item, now);
      const currentState = extractStoredDecisionCardState(
        item.extractionEvidence,
      );
      const result = evaluateClaimAttempt({
        currentState,
        accountId: account.id,
        accountName: account.displayName,
        isItemExpired: expiry.expired,
        expiredReason: expiry.reason,
        leaseDurationMs: body.leaseMs ?? switches.leaseDurationMs,
        now,
      });

      if (!result.ok) {
        throw new ConflictException({
          code: result.code,
          message: result.message,
          ...(result.conflictWith ? { conflictWith: result.conflictWith } : {}),
        });
      }

      const nextEvidence = this.mergeEvidence(
        item.extractionEvidence,
        result.state,
      );
      await this.prisma.item.update({
        where: { id: itemId },
        data: { extractionEvidence: nextEvidence as never },
      });
      await this.prisma.managerActivity
        .create({
          data: {
            accountId: account.id,
            action: "decision_card_claim",
            itemId,
            count: 1,
          },
        })
        .catch(() => null);

      this.invalidatePublicCache();
      return {
        itemId,
        status: result.state.status,
        claim: result.lease,
        tookOverExpired: result.tookOverExpired,
      };
    });
  }

  async revokeClaim(itemId: string, body: RevokeDecisionClaimDto) {
    return this.withItemLock(itemId, async () => {
      const account = await this.resolveAccount(body.accountId);
      const item = await this.prisma.item.findUnique({
        where: { id: itemId },
        select: {
          id: true,
          extractionEvidence: true,
        },
      });
      if (!item) throw new NotFoundException(`Item ${itemId} not found`);

      const currentState = extractStoredDecisionCardState(
        item.extractionEvidence,
      );
      const result = evaluateRevokeClaim({
        currentState,
        accountId: account.id,
        reason: body.reason,
        hasMissingFacts: Boolean(body.returnToNeedsFacts),
      });
      if (!result.ok) {
        throw new ConflictException({
          code: result.code,
          message: result.message,
        });
      }

      const nextEvidence = this.mergeEvidence(
        item.extractionEvidence,
        result.state,
      );
      await this.prisma.item.update({
        where: { id: itemId },
        data: { extractionEvidence: nextEvidence as never },
      });
      await this.prisma.managerActivity
        .create({
          data: {
            accountId: account.id,
            action: "decision_card_revoke_claim",
            itemId,
            count: 1,
          },
        })
        .catch(() => null);

      this.invalidatePublicCache();
      return {
        itemId,
        status: result.state.status,
        revokedLease: result.revokedLease,
      };
    });
  }

  async updateCardStatus(itemId: string, body: DecisionCardStatusDto) {
    return this.withItemLock(itemId, async () => {
      const account = await this.resolveAccount(body.accountId);
      const item = await this.prisma.item.findUnique({
        where: { id: itemId },
        select: { id: true, extractionEvidence: true },
      });
      if (!item) throw new NotFoundException(`Item ${itemId} not found`);

      const currentState = extractStoredDecisionCardState(
        item.extractionEvidence,
      );
      const nextState: StoredDecisionCardState = {
        ...currentState,
        status: body.status as DecisionCardStatus,
        updatedAt: new Date().toISOString(),
      };
      await this.prisma.item.update({
        where: { id: itemId },
        data: {
          extractionEvidence: this.mergeEvidence(
            item.extractionEvidence,
            nextState,
          ) as never,
        },
      });
      await this.prisma.managerActivity
        .create({
          data: {
            accountId: account.id,
            action: `decision_card_${body.status}`,
            itemId,
            count: 1,
          },
        })
        .catch(() => null);
      this.invalidatePublicCache();
      return { itemId, status: nextState.status };
    });
  }

  async submitFeedback(itemId: string, body: DecisionCardFeedbackDto) {
    return this.withItemLock(itemId, async () => {
      const account = await this.resolveAccount(body.accountId);
      const isFact = (FACT_CORRECTION_CODES as readonly string[]).includes(
        body.code,
      );
      const isPref = (PERSONAL_PREFERENCE_CODES as readonly string[]).includes(
        body.code,
      );
      if (!isFact && !isPref) {
        throw new BadRequestException(`Unsupported feedback code: ${body.code}`);
      }
      const kind: "fact_correction" | "personal_preference" = isFact
        ? "fact_correction"
        : "personal_preference";

      const item = await this.prisma.item.findUnique({
        where: { id: itemId },
        select: { id: true, extractionEvidence: true },
      });
      if (!item) throw new NotFoundException(`Item ${itemId} not found`);

      const currentState = extractStoredDecisionCardState(
        item.extractionEvidence,
      );
      const entry: PerUserDecisionFeedback = {
        id: `fb_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        itemId,
        accountId: account.id,
        accountName: account.displayName,
        kind,
        code: body.code as DecisionFeedbackCode,
        field: body.field ?? null,
        oldValue: body.oldValue,
        newValue: body.newValue,
        evidenceSnippet: body.evidenceSnippet ?? null,
        note: body.note?.trim() || null,
        createdAt: new Date().toISOString(),
      };

      const nextState: StoredDecisionCardState = {
        ...currentState,
        feedback: [...currentState.feedback, entry].slice(-100),
        updatedAt: entry.createdAt,
      };
      await this.prisma.item.update({
        where: { id: itemId },
        data: {
          extractionEvidence: this.mergeEvidence(
            item.extractionEvidence,
            nextState,
          ) as never,
        },
      });

      await this.prisma.aiFeedback
        .create({
          data: {
            itemId,
            action: `${kind}:${body.code}:${account.id}`,
            note: entry.note,
          },
        })
        .catch(() => null);

      // Fact corrections also append a local ManualReview record (never sent to MegaSeek).
      if (kind === "fact_correction") {
        await this.prisma.manualReview
          .create({
            data: {
              itemId,
              actor: account.id,
              beforeData: {
                field: body.field ?? body.code,
                value: body.oldValue ?? null,
              } as never,
              afterData: {
                field: body.field ?? body.code,
                value: body.newValue ?? null,
                evidenceSnippet: body.evidenceSnippet ?? null,
                feedbackCode: body.code,
              } as never,
              reason: entry.note ?? `fact_correction:${body.code}`,
            },
          })
          .catch(() => null);
      }

      this.invalidatePublicCache();
      return {
        itemId,
        feedback: entry,
        totalFeedbackCount: nextState.feedback.length,
      };
    });
  }

  async generateInquiryDraft(
    itemId: string,
    body: DecisionCardInquiryDraftDto,
  ) {
    await this.resolveAccount(body.accountId);
    if (!this.negotiationScript) {
      throw new BadRequestException("NegotiationScriptService unavailable");
    }
    return this.negotiationScript.decisionInquiryDraft(itemId, {
      includeCombineShipping: body.includeCombineShipping,
      localTargetPriceYen: body.localTargetPriceYen,
    });
  }

  async evaluateAlerts(body: EvaluateDecisionAlertsDto) {
    const switches = decisionCardSwitchesFromEnv();
    const now = body.asOf ? new Date(body.asOf) : new Date();
    const boards = await this.listDecisionBoards({
      accountId: body.accountId,
      includeExpired: true,
      asOf: now.toISOString(),
    });
    const allCards = [
      ...boards.resaleCandidateBoard,
      ...boards.japanValueBoard,
      ...boards.needsFactsQueue,
      ...boards.expiredCards,
    ];
    const evaluation = evaluateDecisionAlerts(allCards, this.alertHistory, {
      now,
      dailyLimit: body.dailyLimit ?? switches.dailyAlertLimit,
    });

    if (body.commitSent) {
      const cardById = new Map(allCards.map((c) => [c.itemId, c]));
      for (const item of evaluation.deliverable) {
        const card = cardById.get(item.itemId);
        if (!card) continue;
        this.alertHistory.push({
          physicalUnitGroupId: card.physicalUnitGroupId,
          itemId: card.itemId,
          priceFingerprint: card.priceFingerprint,
          factsFingerprint: card.factsFingerprint,
          sentAt: now.toISOString(),
          isUrgent: card.isUrgent,
        });
      }
    }

    return evaluation;
  }

  async recordTelemetryEvents(body: RecordTelemetryEventsDto) {
    const events = Array.isArray(body.events) ? body.events.slice(0, 50) : [];
    if (events.length === 0) {
      return { recorded: 0 };
    }
    const allowedTypes = new Set([
      "impression",
      "click",
      "reject",
      "review_complete",
    ]);
    const rows = events
      .filter((entry) => entry && allowedTypes.has(entry.eventType))
      .map((entry) => {
        const duration =
          typeof entry.reviewDurationMs === "number" &&
          Number.isFinite(entry.reviewDurationMs) &&
          entry.reviewDurationMs >= 0
            ? Math.min(86_400_000, Math.round(entry.reviewDurationMs))
            : null;
        const rank =
          typeof entry.rankPosition === "number" &&
          Number.isFinite(entry.rankPosition) &&
          entry.rankPosition >= 1
            ? Math.min(10_000, Math.floor(entry.rankPosition))
            : null;
        return {
          eventType: entry.eventType,
          surface: (entry.surface || "decision_card").trim().slice(0, 64),
          board: entry.board?.trim().slice(0, 64) || null,
          itemId: entry.itemId?.trim().slice(0, 128) || null,
          physicalUnitGroupId:
            entry.physicalUnitGroupId?.trim().slice(0, 128) || null,
          accountId: body.accountId?.trim().slice(0, 128) || null,
          rejectReason: entry.rejectReason?.trim().slice(0, 80) || null,
          reviewDurationMs: duration,
          searchExperimentId:
            entry.searchExperimentId?.trim().slice(0, 128) || null,
          rankPosition: rank,
          metadata: (entry.metadata ?? undefined) as never,
        };
      });

    if (rows.length === 0) {
      return { recorded: 0 };
    }

    const result = await this.prisma.recommendationTelemetryEvent.createMany({
      data: rows,
    });
    return { recorded: result.count };
  }

  async telemetryBaseline(params: {
    windowDays?: number;
    surface?: string;
    searchExperimentId?: string;
    now?: Date;
  } = {}): Promise<RecommendationTelemetryBaseline> {
    const windowDays = Math.max(
      1,
      Math.min(
        90,
        Number.isFinite(params.windowDays)
          ? Math.floor(params.windowDays!)
          : 7,
      ),
    );
    const until = params.now ?? new Date();
    const since = new Date(until.getTime() - windowDays * 86_400_000);
    const rows = (await this.prisma.recommendationTelemetryEvent.findMany({
      where: {
        createdAt: { gte: since, lte: until },
        ...(params.surface?.trim() ? { surface: params.surface.trim() } : {}),
        ...(params.searchExperimentId?.trim()
          ? { searchExperimentId: params.searchExperimentId.trim() }
          : {}),
      },
      select: {
        eventType: true,
        surface: true,
        board: true,
        itemId: true,
        physicalUnitGroupId: true,
        accountId: true,
        rejectReason: true,
        reviewDurationMs: true,
        searchExperimentId: true,
        rankPosition: true,
        createdAt: true,
      },
      orderBy: { createdAt: "desc" },
      take: 20_000,
    })) as RecommendationTelemetryRow[];

    return computeRecommendationTelemetryBaseline(rows, {
      windowDays,
      since,
      until,
      surface: params.surface?.trim() || null,
      searchExperimentId: params.searchExperimentId?.trim() || null,
    });
  }
}
