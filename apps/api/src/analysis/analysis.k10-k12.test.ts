import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AnalysisService } from "./analysis.service.js";
import { ItemsService } from "../items/items.service.js";

const DAY_MS = 86_400_000;
const AS_OF = new Date("2026-12-29T12:00:00.000Z");

describe("K10-K12 API integration: AnalysisService & ItemsService entity layering", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it("computes K12 comparableMarket and costScenario strictly locally with ZERO AI gateway egress", async () => {
    process.env.CHINA_MARKET_COMPARISON_ENABLED = "true";
    process.env.CHINA_MARKET_COMPARISON_AUTHORIZED = "true";
    process.env.MARKET_VALUATION_V2_ENABLED = "true";

    const subjectItem = {
      id: "subj-1",
      productId: "prod-1",
      sourceItemId: "m-subj",
      titleRaw: "CSM ファイズドライバー 初版",
      descriptionRaw: "本体あり 動作確認済み",
      conditionRaw: "目立った傷や汚れなし",
      conditionGrade: "used",
      listingType: "direct",
      priceCurrent: 6_000,
      shippingFee: 750,
      priceTotalEst: 6_750,
      status: "active",
      needsReview: false,
      bidCount: null,
      detectedAt: new Date(AS_OF.getTime() - 2 * DAY_MS),
      lastSeenAt: new Date(AS_OF.getTime() - 1 * DAY_MS),
      archivedAt: null,
      auctionEndAt: null,
      imageCount: 4,
      source: { key: "mercari", displayName: "Mercari" },
      sourceData: { shippingStatus: "fixed" },
      extractionEvidence: null,
    };

    const peerItems = [
      subjectItem,
      ...Array.from({ length: 10 }, (_, i) => ({
        ...subjectItem,
        id: `peer-${i}`,
        sourceItemId: `y-peer-${i}`,
        priceCurrent: 9_000 + i * 200,
        shippingFee: 0,
        priceTotalEst: 9_000 + i * 200,
        status: "ended",
        bidCount: 6,
        detectedAt: new Date(AS_OF.getTime() - (20 + i) * DAY_MS),
        lastSeenAt: new Date(AS_OF.getTime() - (5 + i) * DAY_MS),
        archivedAt: new Date(AS_OF.getTime() - (5 + i) * DAY_MS),
        auctionEndAt: new Date(AS_OF.getTime() - (5 + i) * DAY_MS),
        source: { key: "yahoo_auctions", displayName: "Yahoo!オークション" },
        sourceData: {
          shippingStatus: "free",
          priceEventHints: {
            statusSignal: "yahoo_auction_won",
            winningBidPrice: 9_000 + i * 200,
            soldTimeIso: new Date(AS_OF.getTime() - (5 + i) * DAY_MS).toISOString(),
          },
        },
      })),
    ];

    const prismaMock = {
      item: {
        findUnique: vi.fn().mockResolvedValue(subjectItem),
        findMany: vi.fn().mockResolvedValue(peerItems),
      },
      exchangeRate: {
        findUnique: vi.fn().mockResolvedValue({
          pair: "JPY_CNY",
          rate: 0.05,
          fetchedAt: new Date(AS_OF.getTime() - 3_600_000),
        }),
      },
    };
    const gatewayMock = {
      configured: vi.fn().mockReturnValue(true),
      executeJson: vi.fn(),
    };
    const productAiMock = {
      execute: vi.fn(),
    };

    const service = new AnalysisService(
      prismaMock as never,
      gatewayMock as never,
      productAiMock as never,
    );

    // K11 spec endpoint
    const spec = service.channelPriceEventAuditSpec();
    expect(Object.keys(spec.channels)).toHaveLength(6);

    // K12 comparable market
    const comps = await service.comparableMarket("subj-1", {
      asOf: AS_OF.toISOString(),
    });
    expect("valuation" in comps).toBe(true);
    if (!("valuation" in comps) || !comps.valuation)
      throw new Error("expected valuation");
    expect(comps.valuation.e1Summary.sampleCount).toBe(10);
    expect(comps.valuation.e1Summary.confidenceTier).toBe("reliable_quantiles");
    expect(comps.valuation.excludedSelfAndRelistCount).toBe(1);

    // K12 cost scenario with exact stress example 850 / 5,350 / -1,198.75
    const costRes = await service.costScenario("subj-1", {
      chinaSourceEnabled: true,
      chinaEvidenceTier: "E1",
      chinaReferencePriceCny: 500,
      chinaObservedAt: new Date(AS_OF.getTime() - 3_600_000).toISOString(),
      platformFeeRate: 0.05,
      chinaFulfillmentCny: 20,
      pickupTravelCostJpy: 0,
      allocatedPackagingAndIntlShippingJpy: 1_200,
      taxesPaymentAndReturnReserveJpy: 300,
      targetMinContributionJpy: 1_500,
      asOf: AS_OF.toISOString(),
    });
    expect(costRes.scenario.localOnly).toBe(true);
    expect(costRes.scenario.status).toBe("ready");
    expect(costRes.scenario.base.conservativeContributionJpy).toBe(850);
    expect(costRes.scenario.base.maxAcceptableJapanItemPriceJpy).toBe(5_350);
    expect(costRes.scenario.stress.contributionJpy).toBe(-1_198.75);

    // China source disabled test
    process.env.CHINA_MARKET_COMPARISON_ENABLED = "false";
    const disabledRes = await service.costScenario("subj-1", {
      chinaReferencePriceCny: 500,
      asOf: AS_OF.toISOString(),
    });
    expect(disabledRes.scenario.status).toBe("china_source_disabled");

    // Hard privacy guarantee: ZERO AI calls!
    expect(gatewayMock.executeJson).not.toHaveBeenCalled();
    expect(productAiMock.execute).not.toHaveBeenCalled();
  });

  it("supports K10 ItemsService neighbor rejection, shadow link creation, and revocation with price+alert rebuild", async () => {
    const primary = {
      id: "it-1",
      productId: "p-1",
      priceCurrent: 10_000,
      shippingFee: 0,
      priceTotalEst: 10_000,
      status: "active",
      extractionEvidence: null as unknown,
    };
    const linked = {
      id: "it-2",
      productId: "p-1",
      priceCurrent: 10_500,
      shippingFee: 0,
      priceTotalEst: 10_500,
      status: "active",
      extractionEvidence: null as unknown,
    };

    const prismaMock = {
      item: {
        findUnique: vi.fn(),
        findMany: vi.fn(),
        update: vi.fn().mockResolvedValue({}),
      },
      manualReview: { create: vi.fn().mockResolvedValue({}) },
      marketSnapshot: { upsert: vi.fn().mockResolvedValue({}) },
      crossMarketOpportunity: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      reviewQueue: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    };

    const itemsService = new ItemsService(prismaMock as never);

    // 1. Reject neighbor
    prismaMock.item.findUnique.mockResolvedValueOnce(primary);
    const rej = await itemsService.rejectEntityNeighbor("it-1", {
      rejectedTargetId: "it-bad",
      targetKind: "item",
      actor: "wang",
      reason: "different_edition",
    });
    expect(rej.rejectedCount).toBe(1);

    // 2. Link physical unit (shadow by default)
    prismaMock.item.findUnique
      .mockResolvedValueOnce(primary)
      .mockResolvedValueOnce(linked);
    const linkRes = await itemsService.linkPhysicalUnit("it-1", {
      linkedItemId: "it-2",
      linkKind: "cross_platform_same_unit",
      actor: "wang",
    });
    expect("link" in linkRes).toBe(true);
    if (!("link" in linkRes) || !linkRes.link) throw new Error("expected link");
    expect(linkRes.shadowOnly).toBe(true);
    expect(linkRes.physicallyDeleted).toBe(false);

    // 3. Revoke physical unit link and verify rebuild
    const activeEvidence = {
      __entityLayering: {
        contractVersion: "k10-v1",
        shadowOnly: false,
        rejectedNeighbors: [],
        physicalUnitLinks: [{ ...linkRes.link, shadowOnly: false }],
      },
    };
    prismaMock.item.findUnique
      .mockResolvedValueOnce({ ...primary, extractionEvidence: activeEvidence })
      .mockResolvedValueOnce({ ...linked, extractionEvidence: activeEvidence });
    prismaMock.item.findMany.mockResolvedValueOnce([
      { ...primary, extractionEvidence: activeEvidence },
      { ...linked, extractionEvidence: activeEvidence },
    ]);

    const revoked = await itemsService.revokePhysicalUnitLink("it-1", {
      linkId: linkRes.link.linkId,
      linkedItemId: "it-2",
      actor: "long",
      reason: "two_separate_units",
    });
    expect(revoked.physicallyDeleted).toBe(false);
    expect(revoked.rebuiltPriceSamples[0]?.independentUnitCount).toBe(2);
    expect(prismaMock.marketSnapshot.upsert).toHaveBeenCalledTimes(1);
    expect(prismaMock.crossMarketOpportunity.updateMany).toHaveBeenCalledTimes(1);
  });
});
