import { describe, expect, it } from "vitest";
import {
  assertPublicCachePayloadClean,
  buildDecisionCard,
  buildDualDecisionBoards,
  buildLocalInquiryDraft,
  evaluateClaimAttempt,
  evaluateDecisionAlerts,
  evaluateRevokeClaim,
  extractStoredDecisionCardState,
  stripPrivateFieldsForPublicCache,
  type DecisionCard,
  type SentAlertRecord,
} from "./decision-cards.js";
import {
  evaluateComparableMarket,
  evaluateLocalResaleCostScenario,
  type ComparableObservation,
} from "./market-valuation.js";
import { classifyPriceAndSaleEvent } from "./price-event-audit.js";

function makeE1Comps(count: number, basePrice: number, asOf: Date): ComparableObservation[] {
  return Array.from({ length: count }, (_, idx) => {
    const soldAt = new Date(asOf.getTime() - (idx + 1) * 86_400_000);
    const price = basePrice + ((idx % 3) - 1) * 300;
    return {
      id: `comp-${idx}`,
      productId: "prod-csm-faiz",
      sourceKey: idx % 2 === 0 ? "yahoo_auctions" : "mercari",
      sourceItemId: `src-comp-${idx}`,
      titleRaw: "CSM ファイズギア 仮面ライダー555",
      priceCurrent: price,
      shippingFee: 0,
      conditionGrade: "used",
      productLine: "csm",
      releaseEdition: "unknown",
      saleStructure: "single",
      excludeFromCompleteComps: false,
      audit: classifyPriceAndSaleEvent({
        itemId: `comp-${idx}`,
        productId: "prod-csm-faiz",
        sourceKey: "yahoo_auctions",
        status: "sold",
        listingType: "auction",
        priceCurrent: price,
        shippingFee: 0,
        priceTotalEst: price,
        winningBidPrice: price,
        bidCount: 5,
        detectedAt: new Date(soldAt.getTime() - 2 * 86_400_000),
        auctionEndAt: soldAt,
        shippingStatus: "free",
      }),
    };
  });
}

describe("K13 decision cards core", () => {
  const asOf = new Date("2026-12-29T12:00:00Z");

  it("separates Japan relative-value board, Resale candidate board, and needs_facts with money provenance", () => {
    const comps = makeE1Comps(12, 10000, asOf);
    const valuation = evaluateComparableMarket(
      {
        itemId: "item-jp-1",
        productId: "prod-csm-faiz",
        sourceKey: "mercari",
        sourceItemId: "m-1",
        listingType: "direct",
        priceCurrent: 6000,
        shippingFee: 0,
        productLine: "csm",
        conditionGrade: "used",
        saleStructure: "single",
      },
      comps,
      { asOf },
    );

    const japanCard = buildDecisionCard({
      itemId: "item-jp-1",
      titleRaw: "CSM ファイズギア 本体 付属品完備 動作確認済み 送料込み",
      titleZh: "CSM 555腰带 含本体 配件齐 已测试 包邮",
      sourceKey: "mercari",
      sourceName: "Mercari",
      sourceUrl: "https://jp.mercari.com/item/m1",
      priceCurrent: 6000,
      shippingFee: 0,
      shippingStatus: "free",
      imageCount: 5,
      status: "active",
      listingType: "direct",
      comparableValuation: valuation,
      chinaSourceEnabled: false,
      now: asOf,
    });

    const resaleScenario = evaluateLocalResaleCostScenario({
      chinaSourceEnabled: true,
      chinaReferencePriceCny: 620,
      chinaEvidenceTier: "E1",
      chinaObservedAt: asOf,
      platformFeeRate: 0.05,
      chinaFulfillmentCny: 20,
      exchangeRate: {
        pair: "CNY_JPY",
        rate: 20,
        fetchedAt: asOf,
      },
      japanItemPriceJpy: 6000,
      japanPriceIncludesShipping: false,
      buyerJapanShippingJpy: 750,
      pickupTravelCostJpy: 0,
      allocatedPackagingAndIntlShippingJpy: 1200,
      taxesPaymentAndReturnReserveJpy: 300,
      targetMinContributionJpy: 1500,
      asOf,
    });

    const resaleCard = buildDecisionCard({
      itemId: "item-resale-1",
      titleRaw: "CSM ファイズギア 本体 付属品完備 動作確認済み",
      sourceKey: "mercari",
      sourceName: "Mercari",
      sourceUrl: "https://jp.mercari.com/item/m2",
      priceCurrent: 6000,
      shippingFee: 750,
      imageCount: 5,
      status: "active",
      listingType: "direct",
      comparableValuation: valuation,
      chinaSourceEnabled: true,
      chinaReference: {
        priceCny: 620,
        evidenceTier: "E1",
        sampleCount: 14,
        observedAt: asOf.toISOString(),
        sourceDetail: "授权中国同版 E1 成交样本",
      },
      localCostScenario: resaleScenario,
      privateCostContext: {
        accountId: "wang",
        targetContributionJpy: 1500,
        partnerAdvanceRatio: 0.7,
      },
      now: asOf,
    });

    const needsFactsCard = buildDecisionCard({
      itemId: "item-box-cod",
      titleRaw: "CSM ファイズギア 本体なし 箱・説明書のみ 着払い",
      sourceKey: "mercari",
      sourceName: "Mercari",
      sourceUrl: "https://jp.mercari.com/item/m3",
      priceCurrent: 2500,
      shippingFee: null,
      shippingStatus: "cod",
      imageCount: 1,
      status: "active",
      listingType: "direct",
      comparableValuation: valuation,
      now: asOf,
    });

    const boards = buildDualDecisionBoards(
      [japanCard, resaleCard, needsFactsCard],
      { asOf },
    );

    expect(boards.japanValueBoard.map((c) => c.itemId)).toEqual(["item-jp-1"]);
    expect(boards.resaleCandidateBoard.map((c) => c.itemId)).toEqual([
      "item-resale-1",
    ]);
    expect(boards.needsFactsQueue.map((c) => c.itemId)).toEqual([
      "item-box-cod",
    ]);

    // Japan board never has resaleScore; resale board has its own score
    expect(japanCard.japanScore).toBeGreaterThan(0);
    expect(japanCard.resaleScore).toBeNull();
    expect(resaleCard.resaleScore).toBeGreaterThan(0);

    // Every amount carries explicit provenance
    expect(japanCard.amounts.listingPrice.source).toBe("listing_source");
    expect(japanCard.amounts.japanReferenceP50.source).toBe("japan_e1_comparable");
    expect(japanCard.amounts.japanReferenceP50.sampleCount).toBe(12);
    expect(resaleCard.amounts.chinaReference?.source).toBe("china_market_comparison");

    // Needs-facts card surfaces key questions & strongest counter-evidence
    expect(needsFactsCard.strongestCounterEvidence).toMatch(/本体|空箱/);
    expect(needsFactsCard.keyQuestions.some((q) => q.field === "main_body")).toBe(true);
    expect(needsFactsCard.keyQuestions.some((q) => q.field === "shipping")).toBe(true);

    // Public cache isolation: stripping privateOverlay passes guard, raw card with privateOverlay throws
    expect(() => assertPublicCachePayloadClean(resaleCard)).toThrow(
      /PUBLIC_CACHE_PRIVACY_VIOLATION/,
    );
    const publicSafe = stripPrivateFieldsForPublicCache(resaleCard);
    expect(() => assertPublicCachePayloadClean(publicSafe)).not.toThrow();
  });

  it("enforces atomic claim conflict, expiry rejection, expired lease takeover, and revocation", () => {
    const initial = extractStoredDecisionCardState(null);
    const t0 = new Date("2026-12-29T10:00:00Z");

    // Expired item cannot be claimed
    const expiredRes = evaluateClaimAttempt({
      currentState: initial,
      accountId: "wang",
      accountName: "王",
      isItemExpired: true,
      expiredReason: "拍卖已结束",
      leaseDurationMs: 900_000,
      now: t0,
    });
    expect(expiredRes.ok).toBe(false);
    if (!expiredRes.ok) expect(expiredRes.code).toBe("ITEM_EXPIRED");

    // Wang claims first
    const wangClaim = evaluateClaimAttempt({
      currentState: initial,
      accountId: "wang",
      accountName: "王",
      isItemExpired: false,
      leaseDurationMs: 900_000,
      now: t0,
    });
    expect(wangClaim.ok).toBe(true);
    if (!wangClaim.ok) return;

    // Long races for the same item 1 minute later -> CLAIM_CONFLICT
    const longRace = evaluateClaimAttempt({
      currentState: wangClaim.state,
      accountId: "long",
      accountName: "龙",
      isItemExpired: false,
      leaseDurationMs: 900_000,
      now: new Date(t0.getTime() + 60_000),
    });
    expect(longRace.ok).toBe(false);
    if (!longRace.ok) {
      expect(longRace.code).toBe("CLAIM_CONFLICT");
      expect(longRace.conflictWith?.claimedById).toBe("wang");
    }

    // Long cannot revoke Wang's active claim
    const wrongRevoke = evaluateRevokeClaim({
      currentState: wangClaim.state,
      accountId: "long",
      hasMissingFacts: false,
      now: new Date(t0.getTime() + 60_000),
    });
    expect(wrongRevoke.ok).toBe(false);

    // After lease expires (16 minutes later), Long can cleanly take over
    const takeover = evaluateClaimAttempt({
      currentState: wangClaim.state,
      accountId: "long",
      accountName: "龙",
      isItemExpired: false,
      leaseDurationMs: 900_000,
      now: new Date(t0.getTime() + 16 * 60_000),
    });
    expect(takeover.ok).toBe(true);
    if (!takeover.ok) return;
    expect(takeover.tookOverExpired).toBe(true);
    expect(takeover.lease.claimedById).toBe("long");

    // Long revokes claim
    const revoked = evaluateRevokeClaim({
      currentState: takeover.state,
      accountId: "long",
      reason: "改选另一件",
      hasMissingFacts: true,
      now: new Date(t0.getTime() + 17 * 60_000),
    });
    expect(revoked.ok).toBe(true);
    if (revoked.ok) {
      expect(revoked.state.status).toBe("needs_facts");
      expect(revoked.revokedLease.status).toBe("revoked");
    }
  });

  it("deduplicates reminders by physical unit, re-alerts on price/fact change, and caps daily alerts at 6", () => {
    const cards: DecisionCard[] = Array.from({ length: 8 }, (_, idx) =>
      buildDecisionCard({
        itemId: `item-${idx}`,
        titleRaw: `CSM ファイズギア ${idx} 送料込み 動作確認済み`,
        sourceKey: "mercari",
        sourceName: "Mercari",
        sourceUrl: `https://jp.mercari.com/item/m${idx}`,
        priceCurrent: 6000 + idx * 100,
        shippingFee: 0,
        shippingStatus: "free",
        imageCount: 4,
        status: "active",
        listingType: idx === 7 ? "auction" : "direct",
        auctionEndAt: idx === 7 ? new Date(asOf.getTime() + 20 * 60_000) : null,
        extractionEvidence:
          idx === 1
            ? {
                __entityLayering: {
                  physicalUnitLinks: [
                    {
                      linkId: "lnk-1",
                      groupId: "unit:item-0",
                      primaryItemId: "item-0",
                      linkedItemId: "item-1",
                      linkKind: "cross_platform_same_unit",
                      status: "active",
                      shadowOnly: false,
                      confidence: 0.95,
                      evidence: ["same serial"],
                      createdAt: asOf.toISOString(),
                    },
                  ],
                },
              }
            : undefined,
        now: asOf,
      }),
    );
    // Align item-0 to same physicalUnitGroupId as item-1
    cards[0]!.physicalUnitGroupId = "unit:item-0";
    cards[1]!.physicalUnitGroupId = "unit:item-0";

    const firstPass = evaluateDecisionAlerts(cards, [], {
      now: asOf,
      dailyLimit: 6,
    });
    // Urgent item-7 is prioritized first; total deliverable capped at 6; item-1 deduped against item-0
    expect(firstPass.deliverable).toHaveLength(6);
    expect(firstPass.deliverable[0]!.itemId).toBe("item-7");
    expect(firstPass.deliverable[0]!.isUrgent).toBe(true);
    expect(
      firstPass.suppressed.some(
        (s) => s.itemId === "item-1" && s.reason === "duplicate_unchanged_unit",
      ),
    ).toBe(true);
    expect(
      firstPass.suppressed.some((s) => s.reason === "daily_limit_reached"),
    ).toBe(true);

    // Re-evaluating unchanged history suppresses duplicates; price drop triggers re-alert
    const history: SentAlertRecord[] = [
      {
        physicalUnitGroupId: cards[0]!.physicalUnitGroupId,
        itemId: cards[0]!.itemId,
        priceFingerprint: cards[0]!.priceFingerprint,
        factsFingerprint: cards[0]!.factsFingerprint,
        sentAt: new Date(asOf.getTime() - 3600_000).toISOString(),
        isUrgent: false,
      },
    ];
    const unchangedEval = evaluateDecisionAlerts([cards[0]!], history, {
      now: asOf,
      dailyLimit: 6,
    });
    expect(unchangedEval.deliverable).toHaveLength(0);
    expect(unchangedEval.suppressed[0]?.reason).toBe("duplicate_unchanged_unit");

    const droppedCard: DecisionCard = {
      ...cards[0]!,
      priceFingerprint: "5200:0:seller_included",
    };
    const priceDropEval = evaluateDecisionAlerts([droppedCard], history, {
      now: asOf,
      dailyLimit: 6,
    });
    expect(priceDropEval.deliverable).toHaveLength(1);
    expect(priceDropEval.deliverable[0]?.reason).toBe("price_changed");
  });

  it("builds draft-only local inquiry scripts without asking already-answered facts or calling external endpoints", () => {
    const draft = buildLocalInquiryDraft({
      itemId: "item-1",
      titleRaw: "CSM ファイズギア 動作確認済み 送料込み",
      descriptionRaw: "本体は綺麗です。説明書や付属品の詳細は写真確認。",
      shippingFee: 0,
      shippingStatus: "free",
      imageCount: 4,
      localTargetPriceYen: 5500,
    });

    expect(draft.mode).toBe("draft_only");
    expect(draft.autoSendAllowed).toBe(false);
    expect(draft.sellerEndpointCalled).toBe(false);
    expect(draft.purchaseEndpointCalled).toBe(false);
    expect(draft.aiUsed).toBe(false);
    expect(draft.questionsAsked).toContain("accessories");
    expect(draft.questionsAsked).not.toContain("shipping");
    expect(draft.questionsAsked).not.toContain("functionality");
    expect(draft.skippedAnsweredQuestions.some((s) => s.startsWith("shipping:"))).toBe(true);
    expect(draft.draftJa).toContain("5,500円");
  });
});
