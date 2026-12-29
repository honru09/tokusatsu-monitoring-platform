import { describe, expect, it } from "vitest";
import {
  SIX_CHANNEL_PRICE_EVENT_SPEC,
  classifyPriceAndSaleEvent,
  compareOldVsNewSoldWindowBias,
  mergePriceEventTimeline,
  priceEventAuditConfigFromEnv,
  type SoldBiasSampleItem,
} from "./price-event-audit.js";

const DAY_MS = 86_400_000;
const AS_OF = new Date("2026-12-29T12:00:00.000Z");

describe("K11: six-channel price & sold-event audit", () => {
  it("documents status/price/date/shipping mappings & samples for all six channels", () => {
    const keys = Object.keys(SIX_CHANNEL_PRICE_EVENT_SPEC).sort();
    expect(keys).toEqual([
      "jimoty",
      "mercari",
      "rakuma",
      "surugaya",
      "yahoo_auctions",
      "yahoo_fleamarket",
    ]);
    for (const spec of Object.values(SIX_CHANNEL_PRICE_EVENT_SPEC)) {
      expect(spec.evidenceSamples.length).toBeGreaterThanOrEqual(1);
      expect(spec.statusMapping.activeSignals.length).toBeGreaterThanOrEqual(1);
      expect(spec.statusMapping.withdrawnOrEndedSignals.length).toBeGreaterThanOrEqual(1);
    }
  });

  it("classifies Yahoo Auctions E1 winning bid vs E3 ongoing auction & 即決 vs E4 0-bid expiry", () => {
    const won = classifyPriceAndSaleEvent({
      sourceKey: "yahoo_auctions",
      status: "ended",
      listingType: "auction",
      priceCurrent: 12_800,
      winningBidPrice: 12_800,
      shippingFee: 750,
      bidCount: 14,
      detectedAt: new Date(AS_OF.getTime() - 45 * DAY_MS),
      auctionEndAt: new Date(AS_OF.getTime() - 5 * DAY_MS),
      statusSignal: "yahoo_auction_won",
    });
    expect(won.evidenceTier).toBe("E1");
    expect(won.priceSemantic).toBe("confirmed_winning_bid");
    expect(won.feeBasis).toBe("fixed_known");
    expect(won.comparablePriceJpy).toBe(13_550);
    expect(won.eventTime.precision).toBe("exact");

    const ongoingWithBuyNow = classifyPriceAndSaleEvent({
      sourceKey: "yahoo_auctions",
      status: "active",
      listingType: "auction",
      priceCurrent: 1_000,
      buyNowPrice: 15_000,
      shippingFee: null,
      bidCount: 3,
      detectedAt: new Date(AS_OF.getTime() - 2 * DAY_MS),
    });
    expect(ongoingWithBuyNow.evidenceTier).toBe("E3");
    expect(ongoingWithBuyNow.priceSemantic).toBe("active_auction_bid");
    expect(ongoingWithBuyNow.buyNowPriceJpy).toBe(15_000);
    expect(ongoingWithBuyNow.comparablePriceJpy).toBeNull();
    expect(ongoingWithBuyNow.eligibleForSoldComps).toBe(false);

    const expiredNoBids = classifyPriceAndSaleEvent({
      sourceKey: "yahoo_auctions",
      status: "ended",
      listingType: "auction",
      priceCurrent: 10_000,
      bidCount: 0,
      statusSignal: "yahoo_auction_ended_no_bids",
    });
    expect(expiredNoBids.evidenceTier).toBe("E4");
    expect(expiredNoBids.eligibleForSoldComps).toBe(false);
  });

  it("separates 送料込み, 着払い, 零元自取, 估计总价, withdrawn/relist, and scrape failure", () => {
    const sellerIncluded = classifyPriceAndSaleEvent({
      sourceKey: "mercari",
      status: "sold",
      listingType: "direct",
      priceCurrent: 8_500,
      shippingFee: 0,
      shippingText: "送料込み(出品者負担)",
      lastActiveAt: new Date(AS_OF.getTime() - 4 * DAY_MS),
      firstSoldAt: new Date(AS_OF.getTime() - 3 * DAY_MS),
    });
    expect(sellerIncluded.evidenceTier).toBe("E2");
    expect(sellerIncluded.feeBasis).toBe("seller_included");
    expect(sellerIncluded.comparablePriceJpy).toBe(8_500);
    expect(sellerIncluded.eventTime.precision).toBe("interval");

    const buyerCod = classifyPriceAndSaleEvent({
      sourceKey: "rakuma",
      status: "sold",
      listingType: "direct",
      priceCurrent: 7_000,
      shippingFee: null,
      priceTotalEst: 7_000,
      shippingText: "着払い(購入者負担)",
      lastActiveAt: new Date(AS_OF.getTime() - 5 * DAY_MS),
      firstSoldAt: new Date(AS_OF.getTime() - 4 * DAY_MS),
    });
    expect(buyerCod.evidenceTier).toBe("E2");
    expect(buyerCod.feeBasis).toBe("buyer_cod");
    expect(buyerCod.priceSemantic).toBe("sold_estimated_total");
    expect(buyerCod.comparablePriceJpy).toBeNull();
    expect(buyerCod.isEstimatedTotalOnly).toBe(true);

    const estimatedTotalOnly = classifyPriceAndSaleEvent({
      sourceKey: "mercari",
      status: "sold",
      listingType: "direct",
      priceCurrent: 9_000,
      shippingFee: null,
      priceTotalEst: 9_000,
    });
    expect(estimatedTotalOnly.feeBasis).toBe("unknown");
    expect(estimatedTotalOnly.comparablePriceJpy).toBeNull();
    expect(estimatedTotalOnly.unknownFields).toContain("shippingFee");

    const zeroYenPickup = classifyPriceAndSaleEvent({
      sourceKey: "jimoty",
      status: "sold",
      listingType: "direct",
      priceCurrent: 0,
      shippingStatus: "local_pickup",
      statusSignal: "jimoty_closed",
    });
    expect(zeroYenPickup.evidenceTier).toBe("E4");
    expect(zeroYenPickup.priceSemantic).toBe("local_pickup_zero");
    expect(zeroYenPickup.feeBasis).toBe("local_pickup_zero");
    expect(zeroYenPickup.eligibleForSoldComps).toBe(false);

    const withdrawn = classifyPriceAndSaleEvent({
      sourceKey: "mercari",
      status: "sold",
      priceCurrent: 8_000,
      withdrawnOrRelisted: true,
      statusSignal: "ITEM_STATUS_STOP",
    });
    expect(withdrawn.evidenceTier).toBe("E4");
    expect(withdrawn.priceSemantic).toBe("withdrawn_or_relisted");

    const http404WithoutSold = classifyPriceAndSaleEvent({
      sourceKey: "mercari",
      status: "sold",
      priceCurrent: 8_000,
      httpStatus: 404,
      statusSignal: "http_404",
    });
    expect(http404WithoutSold.evidenceTier).toBe("E4");

    const scrapeFailed = classifyPriceAndSaleEvent({
      sourceKey: "mercari",
      status: "active",
      priceCurrent: 8_000,
      scrapeFailed: true,
      httpStatus: 429,
      scrapeErrorCode: "HTTP_429",
    });
    expect(scrapeFailed.evidenceTier).toBe("E4");
    expect(scrapeFailed.priceSemantic).toBe("scrape_failure_or_unavailable");
    expect(scrapeFailed.firstSoldAt).toBeNull();
  });

  it("merges timeline across refreshes without fabricating sold time or losing lastActiveAt", () => {
    const t0 = new Date("2026-12-01T00:00:00.000Z");
    const t1 = new Date("2026-12-20T00:00:00.000Z");
    const t2 = new Date("2026-12-21T00:00:00.000Z");
    const t3 = new Date("2026-12-22T00:00:00.000Z");

    const seenActive = mergePriceEventTimeline(
      null,
      {
        sourceKey: "mercari",
        status: "active",
        priceCurrent: 10_000,
        shippingFee: 0,
        detectedAt: t0,
      },
      t1,
    );
    expect(seenActive.observedAt).toBe(t0.toISOString());
    expect(seenActive.lastActiveAt).toBe(t1.toISOString());
    expect(seenActive.firstSoldAt).toBeNull();

    // Scrape failure at t2 must NOT set firstSoldAt
    const afterFailure = mergePriceEventTimeline(
      seenActive,
      {
        sourceKey: "mercari",
        status: "active",
        priceCurrent: 10_000,
        shippingFee: 0,
        scrapeFailed: true,
        httpStatus: 503,
      },
      t2,
    );
    expect(afterFailure.evidenceTier).toBe("E4");
    expect(afterFailure.lastActiveAt).toBe(t1.toISOString());
    expect(afterFailure.firstSoldAt).toBeNull();

    // First confirmed sold at t3 records interval [t1, t3]
    const firstSold = mergePriceEventTimeline(
      afterFailure,
      {
        sourceKey: "mercari",
        status: "sold",
        priceCurrent: 10_000,
        shippingFee: 0,
      },
      t3,
    );
    expect(firstSold.evidenceTier).toBe("E2");
    expect(firstSold.observedAt).toBe(t0.toISOString());
    expect(firstSold.lastActiveAt).toBe(t1.toISOString());
    expect(firstSold.firstSoldAt).toBe(t3.toISOString());
    expect(firstSold.eventTime).toEqual({
      precision: "interval",
      exactAt: null,
      intervalStartAt: t1.toISOString(),
      intervalEndAt: t3.toISOString(),
    });
  });

  it("quantifies old-vs-new 30d/90d sample bias including 40d-early discovery, E4 drops, and boundary uncertainty", () => {
    const samples: SoldBiasSampleItem[] = [
      // 1. Discovered 45d ago, won 5d ago (discovered 40d before sold!) -> missed by OLD 30d, rescued by NEW 30d
      {
        id: "late-sold-e1",
        productId: "p-1",
        status: "sold",
        needsReview: false,
        priceTotalEst: 12_000,
        detectedAt: new Date(AS_OF.getTime() - 45 * DAY_MS),
        audit: classifyPriceAndSaleEvent({
          sourceKey: "yahoo_auctions",
          status: "ended",
          priceCurrent: 12_000,
          shippingFee: 0,
          bidCount: 8,
          detectedAt: new Date(AS_OF.getTime() - 45 * DAY_MS),
          auctionEndAt: new Date(AS_OF.getTime() - 5 * DAY_MS),
          statusSignal: "yahoo_auction_won",
        }),
      },
      // 2. Jimoty 0-yen pickup closed 10d ago -> polluted OLD 30d as 0 yen, dropped as E4 in NEW 30d
      {
        id: "jimoty-zero",
        productId: "p-1",
        status: "sold",
        needsReview: false,
        priceTotalEst: 0,
        detectedAt: new Date(AS_OF.getTime() - 10 * DAY_MS),
        audit: classifyPriceAndSaleEvent({
          sourceKey: "jimoty",
          status: "sold",
          priceCurrent: 0,
          shippingStatus: "local_pickup",
          detectedAt: new Date(AS_OF.getTime() - 10 * DAY_MS),
        }),
      },
      // 3. Mercari withdrawn/404 8d ago -> polluted OLD 30d, dropped as E4 in NEW 30d
      {
        id: "withdrawn-404",
        productId: "p-1",
        status: "sold",
        needsReview: false,
        priceTotalEst: 5_000,
        detectedAt: new Date(AS_OF.getTime() - 8 * DAY_MS),
        audit: classifyPriceAndSaleEvent({
          sourceKey: "mercari",
          status: "sold",
          priceCurrent: 5_000,
          httpStatus: 404,
          detectedAt: new Date(AS_OF.getTime() - 8 * DAY_MS),
        }),
      },
      // 4. E2 sold with interval straddling 30d boundary (lastActive 35d ago, firstSold 25d ago) -> boundaryUncertain in 30d!
      {
        id: "straddle-30d",
        productId: "p-1",
        status: "sold",
        needsReview: false,
        priceTotalEst: 11_000,
        detectedAt: new Date(AS_OF.getTime() - 40 * DAY_MS),
        audit: classifyPriceAndSaleEvent({
          sourceKey: "mercari",
          status: "sold",
          priceCurrent: 11_000,
          shippingFee: 0,
          detectedAt: new Date(AS_OF.getTime() - 40 * DAY_MS),
          lastActiveAt: new Date(AS_OF.getTime() - 35 * DAY_MS),
          firstSoldAt: new Date(AS_OF.getTime() - 25 * DAY_MS),
        }),
      },
      // 5. Normal recent E2 inside 30d window
      {
        id: "recent-e2",
        productId: "p-1",
        status: "sold",
        needsReview: false,
        priceTotalEst: 10_000,
        detectedAt: new Date(AS_OF.getTime() - 12 * DAY_MS),
        audit: classifyPriceAndSaleEvent({
          sourceKey: "yahoo_fleamarket",
          status: "sold",
          priceCurrent: 10_000,
          shippingFee: 0,
          detectedAt: new Date(AS_OF.getTime() - 12 * DAY_MS),
          lastActiveAt: new Date(AS_OF.getTime() - 6 * DAY_MS),
          firstSoldAt: new Date(AS_OF.getTime() - 4 * DAY_MS),
        }),
      },
    ];

    const bias30 = compareOldVsNewSoldWindowBias(samples, {
      asOf: AS_OF,
      windowDays: 30,
    });
    expect(bias30.oldLogic.sampleCount).toBe(3); // jimoty-zero, withdrawn-404, recent-e2
    expect(bias30.oldLogic.medianPriceJpy).toBe(5_000); // dragged down by 0 & 5000!
    expect(bias30.newLogic.e1Count).toBe(1); // late-sold-e1 rescued!
    expect(bias30.newLogic.rescuedLateSoldCount).toBe(1);
    expect(bias30.newLogic.droppedE4Count).toBe(2); // jimoty-zero + withdrawn-404
    expect(bias30.newLogic.e2BoundaryUncertainCount).toBe(1); // straddle-30d
    expect(bias30.newLogic.e2ExactOrInsideCount).toBe(1); // recent-e2
    expect(bias30.newLogic.e1MedianPriceJpy).toBe(12_000);
    expect(bias30.bias.medianBiasJpy).toBe(-7_000);

    // On 90d window, straddle-30d is strictly inside 90d
    const bias90 = compareOldVsNewSoldWindowBias(samples, {
      asOf: AS_OF,
      windowDays: 90,
    });
    expect(bias90.newLogic.e2ExactOrInsideCount).toBe(2);
    expect(bias90.newLogic.e2BoundaryUncertainCount).toBe(0);

    // K19 switches default enabled + shadow
    const switches = priceEventAuditConfigFromEnv({});
    expect(switches.enabled).toBe(true);
    expect(switches.shadowMode).toBe(true);
  });
});
