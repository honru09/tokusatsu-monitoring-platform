import { ConflictException, ValidationPipe } from "@nestjs/common";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RecordTelemetryEventsDto } from "./collaboration.dto.js";
import { DecisionCardService } from "./decision-card.service.js";
import { NegotiationScriptService } from "./negotiation-script.service.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function createDecisionCardFixture() {
  const now = new Date("2026-12-29T12:00:00Z");
  const accounts = new Map([
    ["wang", { id: "wang", displayName: "王", active: true }],
    ["long", { id: "long", displayName: "龙", active: true }],
  ]);

  const comps = Array.from({ length: 12 }, (_, idx) => {
    const soldAt = new Date(now.getTime() - (idx + 1) * 86_400_000);
    return {
      id: `comp-${idx}`,
      productId: "prod-1",
      sourceItemId: `ya-${idx}`,
      sourceUrl: `https://page.auctions.yahoo.co.jp/jp/auction/ya-${idx}`,
      titleRaw: "CSM ファイズギア 仮面ライダー555",
      descriptionRaw: "本体・付属品完備 動作確認済み",
      conditionRaw: "目立った傷や汚れなし",
      conditionGrade: "used",
      priceCurrent: 10_000,
      shippingFee: 0,
      priceTotalEst: 10_000,
      status: "sold",
      listingType: "auction",
      bidCount: 6,
      imageCount: 5,
      detectedAt: new Date(soldAt.getTime() - 2 * 86_400_000),
      lastSeenAt: soldAt,
      archivedAt: soldAt,
      deletedAt: null,
      ignored: false,
      auctionEndAt: soldAt,
      updatedAt: soldAt,
      extractionEvidence: {},
      sourceData: { shippingStatus: "free" },
      source: { key: "yahoo_auctions", displayName: "Yahoo!オークション" },
      product: null,
    };
  });

  const liveItems = new Map<string, any>([
    [
      "item-jp",
      {
        id: "item-jp",
        productId: "prod-1",
        sourceItemId: "m-jp-1",
        sourceUrl: "https://jp.mercari.com/item/m-jp-1",
        titleRaw: "CSM ファイズギア 本体 付属品完備 動作確認済み 送料込み",
        titleZh: "CSM 555腰带 含本体 配件齐 已测试 包邮",
        descriptionRaw: "本体美品、付属品完備、動作確認済み、送料込み。",
        conditionRaw: "目立った傷や汚れなし",
        conditionGrade: "used",
        priceCurrent: 6000,
        shippingFee: 0,
        priceTotalEst: 6000,
        status: "active",
        listingType: "direct",
        bidCount: null,
        imageCount: 5,
        detectedAt: new Date("2026-12-29T10:00:00Z"),
        lastSeenAt: now,
        archivedAt: null,
        deletedAt: null,
        ignored: false,
        auctionEndAt: null,
        updatedAt: now,
        extractionEvidence: {},
        sourceData: { shippingStatus: "free" },
        source: { key: "mercari", displayName: "Mercari" },
        product: {
          marketComparisons: [
            {
              status: "ready",
              referencePriceCny: 620,
              matchedCount: 12,
              observedAt: now,
            },
          ],
        },
      },
    ],
    [
      "item-needs-facts",
      {
        id: "item-needs-facts",
        productId: "prod-1",
        sourceItemId: "m-box-1",
        sourceUrl: "https://jp.mercari.com/item/m-box-1",
        titleRaw: "CSM ファイズギア 本体なし 箱・説明書のみ 着払い",
        titleZh: "CSM 555腰带 无本体 仅箱说 到付",
        descriptionRaw: "本体なし、箱と説明書のみ、着払いです。",
        conditionRaw: "やや傷や汚れあり",
        conditionGrade: "used",
        priceCurrent: 2200,
        shippingFee: null,
        priceTotalEst: 2200,
        status: "active",
        listingType: "direct",
        bidCount: null,
        imageCount: 1,
        detectedAt: new Date("2026-12-29T10:30:00Z"),
        lastSeenAt: now,
        archivedAt: null,
        deletedAt: null,
        ignored: false,
        auctionEndAt: null,
        updatedAt: now,
        extractionEvidence: {},
        sourceData: { shippingStatus: "cod" },
        source: { key: "mercari", displayName: "Mercari" },
        product: { marketComparisons: [] },
      },
    ],
    [
      "item-expired",
      {
        id: "item-expired",
        productId: "prod-1",
        sourceItemId: "m-exp-1",
        sourceUrl: "https://jp.mercari.com/item/m-exp-1",
        titleRaw: "CSM ファイズギア 終了済み",
        titleZh: null,
        descriptionRaw: null,
        conditionRaw: null,
        conditionGrade: "used",
        priceCurrent: 5500,
        shippingFee: 0,
        priceTotalEst: 5500,
        status: "sold",
        listingType: "direct",
        bidCount: null,
        imageCount: 3,
        detectedAt: new Date("2026-12-28T10:00:00Z"),
        lastSeenAt: now,
        archivedAt: null,
        deletedAt: null,
        ignored: false,
        auctionEndAt: null,
        updatedAt: now,
        extractionEvidence: {},
        sourceData: { shippingStatus: "free" },
        source: { key: "mercari", displayName: "Mercari" },
        product: { marketComparisons: [] },
      },
    ],
  ]);

  const manualReviews: any[] = [];
  const aiFeedbacks: any[] = [];

  const prisma = {
    managerAccount: {
      findUnique: vi.fn(async ({ where }: any) => accounts.get(where.id) ?? null),
    },
    item: {
      findMany: vi.fn(async ({ where }: any) => {
        if (where?.productId?.in) {
          return [...liveItems.values(), ...comps];
        }
        return [...liveItems.values()];
      }),
      findUnique: vi.fn(async ({ where }: any) => liveItems.get(where.id) ?? null),
      update: vi.fn(async ({ where, data }: any) => {
        const existing = liveItems.get(where.id);
        const updated = { ...existing, ...data };
        liveItems.set(where.id, updated);
        return updated;
      }),
    },
    exchangeRate: {
      findUnique: vi.fn(async () => ({
        pair: "CNY_JPY",
        rate: 20,
        fetchedAt: now,
      })),
    },
    managerActivity: {
      create: vi.fn(async (args: any) => args.data),
    },
    aiFeedback: {
      create: vi.fn(async (args: any) => {
        aiFeedbacks.push(args.data);
        return args.data;
      }),
    },
    manualReview: {
      create: vi.fn(async (args: any) => {
        manualReviews.push(args.data);
        return args.data;
      }),
    },
  };

  const gateway = {
    executeJson: vi.fn(),
  };
  const negotiationScript = new NegotiationScriptService(
    prisma as never,
    gateway as never,
  );
  const service = new DecisionCardService(prisma as never, negotiationScript);

  return { service, prisma, gateway, manualReviews, aiFeedbacks, liveItems };
}

describe("K13 DecisionCardService", () => {
  it("handles concurrent two-session claim race cleanly, rejects expired items, and allows revoke", async () => {
    const { service } = createDecisionCardFixture();

    // Concurrent race between Wang and Long on the exact same item
    const [resA, resB] = await Promise.allSettled([
      service.claimCard("item-jp", { accountId: "wang" }),
      service.claimCard("item-jp", { accountId: "long" }),
    ]);
    const fulfilled = [resA, resB].filter((r) => r.status === "fulfilled");
    const rejected = [resA, resB].filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
      ConflictException,
    );

    const winnerId = (fulfilled[0] as PromiseFulfilledResult<any>).value.claim
      .claimedById;
    const loserId = winnerId === "wang" ? "long" : "wang";

    // Winner revokes claim -> loser can claim
    const revoked = await service.revokeClaim("item-jp", {
      accountId: winnerId,
      reason: "转交搭档跟进",
    });
    expect(revoked.status).toBe("unreviewed");

    const secondClaim = await service.claimCard("item-jp", {
      accountId: loserId,
    });
    expect(secondClaim.claim.claimedById).toBe(loserId);

    // Expired item cannot be claimed
    await expect(
      service.claimCard("item-expired", { accountId: "wang" }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it("isolates private cost overlays from shared public cache and works with AI disabled", async () => {
    vi.stubEnv("AI_EGRESS_DISABLED", "true");
    vi.stubEnv("CHINA_MARKET_COMPARISON_ENABLED", "true");
    vi.stubEnv("CHINA_MARKET_COMPARISON_AUTHORIZED", "true");

    const { service, gateway } = createDecisionCardFixture();

    // Wang saves strictly private cost parameters
    await service.savePrivateCostOverlay("item-jp", {
      accountId: "wang",
      targetContributionJpy: 1800,
      partnerAdvanceRatio: 0.75,
      chinaPlatformFeeRate: 0.05,
      chinaFulfillmentCny: 20,
      internationalShippingJpy: 1200,
      pickupTravelJpy: 400,
      packagingJpy: 100,
      taxAndReserveJpy: 300,
    });

    const wangBoards = await service.listDecisionBoards({ accountId: "wang" });
    const longBoards = await service.listDecisionBoards({ accountId: "long" });

    expect(wangBoards.aiMode).toBe("local_only");
    expect(gateway.executeJson).not.toHaveBeenCalled();

    const wangCard = [
      ...wangBoards.japanValueBoard,
      ...wangBoards.resaleCandidateBoard,
    ].find((c) => c.itemId === "item-jp");
    const longCard = [
      ...longBoards.japanValueBoard,
      ...longBoards.resaleCandidateBoard,
    ].find((c) => c.itemId === "item-jp");

    expect(wangCard?.privateOverlay?.accountId).toBe("wang");
    expect(wangCard?.privateOverlay?.targetContributionJpy).toBe(1800);
    // Long MUST NEVER see Wang's private cost overlay
    expect(longCard?.privateOverlay).toBeUndefined();

    // Inspect shared public cache directly -> zero private fields
    const cacheAudit = service.inspectPublicCacheForAudit();
    expect(cacheAudit.entryCount).toBeGreaterThan(0);
    const serializedCache = JSON.stringify(cacheAudit.entries);
    expect(serializedCache).not.toContain("privateOverlay");
    expect(serializedCache).not.toContain("targetContributionJpy");
    expect(serializedCache).not.toContain("partnerAdvanceRatio");
    expect(serializedCache).not.toContain("1800");
  });

  it("persists independent per-user feedback and generates draft-only inquiry scripts with ZERO calls to seller/purchase endpoints", async () => {
    vi.stubEnv("AI_EGRESS_DISABLED", "true");
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const { service, gateway, manualReviews } = createDecisionCardFixture();

    await service.submitFeedback("item-needs-facts", {
      accountId: "wang",
      code: "parts_as_complete",
      field: "mainBody",
      oldValue: "present",
      newValue: "packaging_or_parts_only",
      evidenceSnippet: "本体なし 箱・説明書のみ",
    });
    await service.submitFeedback("item-needs-facts", {
      accountId: "long",
      code: "no_need_to_buy",
      note: "已有库存",
    });

    expect(manualReviews).toHaveLength(1); // Only fact_correction creates ManualReview

    const draft = await service.generateInquiryDraft("item-needs-facts", {
      accountId: "wang",
      includeCombineShipping: true,
      localTargetPriceYen: 1800,
    });
    expect(draft.mode).toBe("draft_only");
    expect(draft.autoSendAllowed).toBe(false);
    expect(draft.sellerEndpointCalled).toBe(false);
    expect(draft.purchaseEndpointCalled).toBe(false);
    expect(draft.draftJa).toContain("1,800円");
    expect(gateway.executeJson).not.toHaveBeenCalled();
    // Zero outbound HTTP calls to any seller messaging / bidding / purchase endpoints
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("R6: records recommendation telemetry (impressions/clicks/reject reasons/review duration) and computes K17 search-gain baseline", async () => {
    const telemetryStore: Array<Record<string, unknown>> = [];
    const prisma = {
      recommendationTelemetryEvent: {
        createMany: vi.fn(async ({ data }: { data: Array<Record<string, unknown>> }) => {
          const now = new Date("2026-12-30T08:00:00Z");
          for (const row of data) {
            telemetryStore.push({ ...row, createdAt: now });
          }
          return { count: data.length };
        }),
        findMany: vi.fn(async () => telemetryStore),
      },
    };
    const service = new DecisionCardService(prisma as never);

    const rec = await service.recordTelemetryEvents({
      accountId: "wang",
      events: [
        { eventType: "impression", surface: "decision_card", board: "japan_value", itemId: "item-1", physicalUnitGroupId: "grp-1", searchExperimentId: "k17-exp-a", rankPosition: 1 },
        { eventType: "impression", surface: "decision_card", board: "japan_value", itemId: "item-2", physicalUnitGroupId: "grp-2", searchExperimentId: "k17-exp-a", rankPosition: 2 },
        { eventType: "impression", surface: "decision_card", board: "needs_facts", itemId: "item-3", physicalUnitGroupId: "grp-3", searchExperimentId: "k17-exp-b", rankPosition: 1 },
        { eventType: "click", surface: "decision_card", board: "japan_value", itemId: "item-1", physicalUnitGroupId: "grp-1", searchExperimentId: "k17-exp-a", rankPosition: 1 },
        { eventType: "review_complete", surface: "decision_card", board: "japan_value", itemId: "item-1", physicalUnitGroupId: "grp-1", reviewDurationMs: 12_500, searchExperimentId: "k17-exp-a" },
        { eventType: "reject", surface: "decision_card", board: "japan_value", itemId: "item-2", physicalUnitGroupId: "grp-2", rejectReason: "parts_as_complete", searchExperimentId: "k17-exp-a" },
        { eventType: "review_complete", surface: "decision_card", board: "japan_value", itemId: "item-2", physicalUnitGroupId: "grp-2", rejectReason: "parts_as_complete", reviewDurationMs: 4_500, searchExperimentId: "k17-exp-a" },
      ],
    });
    expect(rec.recorded).toBe(7);

    const baseline = await service.telemetryBaseline({
      windowDays: 7,
      now: new Date("2026-12-30T09:00:00Z"),
    });
    expect(baseline.impressions).toBe(3);
    expect(baseline.uniqueImpressedItems).toBe(3);
    expect(baseline.clicks).toBe(1);
    expect(baseline.ctr).toBeCloseTo(1 / 3, 3);
    expect(baseline.rejects).toBe(1);
    expect(baseline.rejectReasonBreakdown).toEqual({ parts_as_complete: 1 });
    expect(baseline.reviewCompletions).toBe(2);
    expect(baseline.reviewDurationMs).toMatchObject({
      count: 2,
      avgMs: 8_500,
      p50Ms: 4_500,
      p95Ms: 12_500,
    });
    expect(baseline.byBoard.japan_value).toMatchObject({
      impressions: 2,
      clicks: 1,
      rejects: 1,
      ctr: 0.5,
    });
    expect(baseline.searchGainByExperiment).toEqual([
      expect.objectContaining({
        experimentId: "k17-exp-a",
        impressions: 2,
        uniqueImpressedItems: 2,
        clicks: 1,
        rejects: 1,
        ctr: 0.5,
        avgReviewDurationMs: 8_500,
      }),
      expect.objectContaining({
        experimentId: "k17-exp-b",
        impressions: 1,
        clicks: 0,
        ctr: 0,
      }),
    ]);
  });

  it("R7: RecordTelemetryEventsDto ValidationPipe preserves null rankPosition/reviewDurationMs as undefined instead of coercing to 0", async () => {
    const pipe = new ValidationPipe({ whitelist: true, transform: true });
    const transformed = (await pipe.transform(
      {
        accountId: "wang",
        events: [
          {
            eventType: "impression",
            surface: "search_result",
            itemId: "item-1",
            rankPosition: null,
            reviewDurationMs: null,
          },
          {
            eventType: "review_complete",
            surface: "decision_card",
            itemId: "item-1",
            rankPosition: 3,
            reviewDurationMs: 2500,
          },
        ],
      },
      { type: "body", metatype: RecordTelemetryEventsDto },
    )) as RecordTelemetryEventsDto;

    expect(transformed.events).toHaveLength(2);
    expect(transformed.events[0]?.rankPosition).toBeUndefined();
    expect(transformed.events[0]?.reviewDurationMs).toBeUndefined();
    expect(transformed.events[1]?.rankPosition).toBe(3);
    expect(transformed.events[1]?.reviewDurationMs).toBe(2500);
  });
});
