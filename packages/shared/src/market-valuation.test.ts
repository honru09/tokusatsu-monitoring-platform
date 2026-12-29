import { describe, expect, it } from "vitest";
import {
  classifyPriceAndSaleEvent,
  evaluateComparableMarket,
  evaluateLocalResaleCostScenario,
  marketValuationSwitchesFromEnv,
  type ComparableObservation,
  type ComparableSubject,
} from "./index.js";

const DAY_MS = 86_400_000;
const AS_OF = new Date("2026-12-29T12:00:00.000Z");

function makeE1Comp(
  index: number,
  priceJpy: number,
  overrides: Partial<ComparableObservation> & {
    daysAgo?: number;
    eventAtOverride?: Date;
  } = {},
): ComparableObservation {
  const daysAgo = overrides.daysAgo ?? 5 + (index % 15);
  const eventAt =
    overrides.eventAtOverride ?? new Date(AS_OF.getTime() - daysAgo * DAY_MS);
  const detectedAt = new Date(eventAt.getTime() - 2 * DAY_MS);
  return {
    id: overrides.id ?? `comp-${index}`,
    productId: "prod-csm-faiz",
    sourceKey: overrides.sourceKey ?? (index % 2 === 0 ? "yahoo_auctions" : "mercari"),
    sourceItemId: overrides.sourceItemId ?? `src-comp-${index}`,
    titleRaw: overrides.titleRaw ?? `CSM ファイズドライバー #${index}`,
    priceCurrent: priceJpy,
    shippingFee: overrides.shippingFee !== undefined ? overrides.shippingFee : 0,
    conditionGrade: overrides.conditionGrade ?? "used",
    productLine: overrides.productLine ?? "csm",
    releaseEdition: overrides.releaseEdition ?? "first",
    saleStructure: overrides.saleStructure ?? "single",
    excludeFromCompleteComps: overrides.excludeFromCompleteComps ?? false,
    audit:
      overrides.audit ??
      classifyPriceAndSaleEvent({
        sourceKey: overrides.sourceKey ?? "yahoo_auctions",
        status: "ended",
        priceCurrent: priceJpy,
        shippingFee: overrides.shippingFee !== undefined ? overrides.shippingFee : 0,
        bidCount: 5,
        detectedAt,
        explicitEventAt: eventAt,
        statusSignal: "confirmed_sale",
      }),
    extractionEvidence: overrides.extractionEvidence,
  };
}

const SUBJECT: ComparableSubject = {
  itemId: "subject-1",
  productId: "prod-csm-faiz",
  sourceKey: "mercari",
  sourceItemId: "src-subject-1",
  listingType: "direct",
  priceCurrent: 6_000,
  shippingFee: 750,
  productLine: "csm",
  releaseEdition: "first",
  conditionGrade: "used",
  saleStructure: "single",
};

describe("K12: comparable market valuation", () => {
  it("enforces exact 0 / 4 / 5 / 9 / 10 sample-size confidence boundaries", () => {
    const build = (n: number) =>
      evaluateComparableMarket(
        SUBJECT,
        Array.from({ length: n }, (_, i) => makeE1Comp(i, 8_000 + i * 200)),
        { asOf: AS_OF },
      );

    // n = 0
    const r0 = build(0);
    expect(r0.e1Summary.sampleCount).toBe(0);
    expect(r0.e1Summary.confidenceTier).toBe("none");
    expect(r0.e1Summary.p50Jpy).toBeNull();
    expect(r0.e1Summary.autoRecommendAllowed).toBe(false);
    expect(r0.japanRelativeDiscount.calculable).toBe(false);

    // n = 4 -> case_only (no quantiles!)
    const r4 = build(4);
    expect(r4.e1Summary.sampleCount).toBe(4);
    expect(r4.e1Summary.confidenceTier).toBe("case_only");
    expect(r4.e1Summary.p25Jpy).toBeNull();
    expect(r4.e1Summary.p50Jpy).toBeNull();
    expect(r4.e1Summary.p75Jpy).toBeNull();
    expect(r4.e1Summary.cases).toHaveLength(4);
    expect(r4.e1Summary.autoRecommendAllowed).toBe(false);
    expect(r4.japanRelativeDiscount.calculable).toBe(false);

    // n = 5 -> low_confidence_range (range + p50, no p25/p75, no auto-recommend)
    const r5 = build(5);
    expect(r5.e1Summary.sampleCount).toBe(5);
    expect(r5.e1Summary.confidenceTier).toBe("low_confidence_range");
    expect(r5.e1Summary.minJpy).not.toBeNull();
    expect(r5.e1Summary.maxJpy).not.toBeNull();
    expect(r5.e1Summary.p50Jpy).not.toBeNull();
    expect(r5.e1Summary.p25Jpy).toBeNull();
    expect(r5.e1Summary.p75Jpy).toBeNull();
    expect(r5.e1Summary.autoRecommendAllowed).toBe(false);

    // n = 9 -> still low_confidence_range
    const r9 = build(9);
    expect(r9.e1Summary.sampleCount).toBe(9);
    expect(r9.e1Summary.confidenceTier).toBe("low_confidence_range");
    expect(r9.e1Summary.p25Jpy).toBeNull();
    expect(r9.e1Summary.autoRecommendAllowed).toBe(false);

    // n = 10 -> reliable_quantiles (full P25/P50/P75 + autoRecommendAllowed)
    const r10 = build(10);
    expect(r10.e1Summary.sampleCount).toBe(10);
    expect(r10.e1Summary.confidenceTier).toBe("reliable_quantiles");
    expect(r10.e1Summary.p25Jpy).not.toBeNull();
    expect(r10.e1Summary.p50Jpy).not.toBeNull();
    expect(r10.e1Summary.p75Jpy).not.toBeNull();
    expect(r10.e1Summary.autoRecommendAllowed).toBe(true);
    expect(r10.windowUsed).toBe("30d");
    expect(r10.japanRelativeDiscount.calculable).toBe(true);
  });

  it("excludes self, subject relists, future time-leakage sales, wrong editions, sets, and box-only items with counter-evidence", () => {
    const validComps = Array.from({ length: 5 }, (_, i) =>
      makeE1Comp(i, 10_000 + i * 100),
    );
    const selfRow = makeE1Comp(100, 6_750, {
      id: "subject-1",
      sourceKey: "mercari",
      sourceItemId: "src-subject-1",
    });
    const relistRow = makeE1Comp(101, 6_900, {
      id: "subject-relist",
    });
    const futureLeakRow = makeE1Comp(102, 20_000, {
      id: "future-leak-1",
      eventAtOverride: new Date(AS_OF.getTime() + 2 * DAY_MS),
    });
    const wrongEditionRow = makeE1Comp(103, 5_000, {
      id: "dx-wrong-line",
      productLine: "dx",
    });
    const boxOnlyRow = makeE1Comp(104, 1_500, {
      id: "box-only-1",
      excludeFromCompleteComps: true,
    });
    const setLotRow = makeE1Comp(105, 35_000, {
      id: "set-lot-1",
      saleStructure: "set_lot",
    });

    const result = evaluateComparableMarket(
      SUBJECT,
      [
        ...validComps,
        selfRow,
        relistRow,
        futureLeakRow,
        wrongEditionRow,
        boxOnlyRow,
        setLotRow,
      ],
      {
        asOf: AS_OF,
        physicalUnitLinks: [
          {
            linkId: "relist-link-1",
            groupId: "grp-subj",
            primaryItemId: "subject-1",
            linkedItemId: "subject-relist",
            linkKind: "relist",
            status: "active",
            reversible: true,
            shadowOnly: false,
            confidence: 0.95,
            evidence: ["same seller relist"],
            createdAt: "2026-12-20T00:00:00.000Z",
            createdBy: "system",
          },
        ],
      },
    );

    expect(result.e1Summary.sampleCount).toBe(5);
    expect(result.excludedSelfAndRelistCount).toBe(2);
    expect(result.excludedFutureLeakCount).toBe(1);
    const reasonCodes = result.counterEvidence.map((c) => c.reasonCode);
    expect(reasonCodes).toEqual(
      expect.arrayContaining([
        "self_excluded",
        "relist_or_same_physical_unit",
        "future_time_leak",
        "version_mismatch",
        "incomplete_or_box_only",
        "set_vs_single_mismatch",
      ]),
    );
  });
});

describe("K12: strictly-local resale cost & joint stress scenario engine", () => {
  const baseValidInput = {
    chinaSourceEnabled: true,
    chinaEvidenceTier: "E1" as const,
    chinaReferencePriceCny: 500,
    chinaObservedAt: new Date(AS_OF.getTime() - 2 * 3_600_000),
    exchangeRate: {
      pair: "CNY_JPY" as const,
      rate: 20,
      fetchedAt: new Date(AS_OF.getTime() - 1 * 3_600_000),
    },
    platformFeeRate: 0.05,
    chinaFulfillmentCny: 20,
    japanItemPriceJpy: 6_000,
    japanPriceIncludesShipping: false,
    buyerJapanShippingJpy: 750,
    pickupTravelCostJpy: 0,
    allocatedPackagingAndIntlShippingJpy: 1_200,
    taxesPaymentAndReturnReserveJpy: 300,
    targetMinContributionJpy: 1_500,
    asOf: AS_OF,
  };

  it("reproduces the exact reference stress test: 850 / 5,350 / -1,198.75", () => {
    const res = evaluateLocalResaleCostScenario(baseValidInput);

    expect(res.localOnly).toBe(true);
    expect(res.status).toBe("ready");
    expect(res.scenarioKind).toBe("sold_backed");
    expect(res.profitClaimAllowed).toBe(true);
    expect(res.base.conservativeContributionJpy).toBe(850);
    expect(res.base.maxAcceptableJapanItemPriceJpy).toBe(5_350);
    expect(res.stress.chinaPriceCny).toBe(425);
    expect(res.stress.jpyPerCnyRate).toBe(19);
    expect(res.stress.allocatedIntlShippingJpy).toBe(1_440);
    expect(res.stress.contributionJpy).toBe(-1_198.75);
    expect(res.stress.passesZeroFloor).toBe(false);

    // Also works identically when rate is given as JPY_CNY = 0.05
    const resInversePair = evaluateLocalResaleCostScenario({
      ...baseValidInput,
      exchangeRate: {
        pair: "JPY_CNY",
        rate: 0.05,
        fetchedAt: new Date(AS_OF.getTime() - 1 * 3_600_000),
      },
    });
    expect(resInversePair.status).toBe("ready");
    expect(resInversePair.base.conservativeContributionJpy).toBe(850);
    expect(resInversePair.stress.contributionJpy).toBe(-1_198.75);
  });

  it("rejects inverted and stale exchange rates into needs_facts", () => {
    const inverted1 = evaluateLocalResaleCostScenario({
      ...baseValidInput,
      exchangeRate: {
        pair: "CNY_JPY",
        rate: 0.05, // wrong direction!
        fetchedAt: new Date(AS_OF.getTime() - 1 * 3_600_000),
      },
    });
    expect(inverted1.status).toBe("needs_facts");
    expect(inverted1.missingFacts).toContain("exchange_rate_direction_mismatch");

    const inverted2 = evaluateLocalResaleCostScenario({
      ...baseValidInput,
      exchangeRate: {
        pair: "JPY_CNY",
        rate: 20, // wrong direction!
        fetchedAt: new Date(AS_OF.getTime() - 1 * 3_600_000),
      },
    });
    expect(inverted2.status).toBe("needs_facts");
    expect(inverted2.missingFacts).toContain("exchange_rate_direction_mismatch");

    const stale = evaluateLocalResaleCostScenario({
      ...baseValidInput,
      exchangeRate: {
        pair: "CNY_JPY",
        rate: 20,
        fetchedAt: new Date(AS_OF.getTime() - 48 * 3_600_000), // > 36h
      },
    });
    expect(stale.status).toBe("needs_facts");
    expect(stale.missingFacts).toContain("exchange_rate_stale");
  });

  it("distinguishes unknown fees (needs_facts) from verified-zero fees (ready) and blocks double-counted shipping", () => {
    const unknownFees = evaluateLocalResaleCostScenario({
      ...baseValidInput,
      buyerJapanShippingJpy: null,
      pickupTravelCostJpy: undefined,
      taxesPaymentAndReturnReserveJpy: null,
    });
    expect(unknownFees.status).toBe("needs_facts");
    expect(unknownFees.missingFacts).toEqual(
      expect.arrayContaining([
        "buyer_japan_shipping",
        "pickup_travel_cost",
        "taxes_and_reserve",
      ]),
    );
    expect(unknownFees.base.conservativeContributionJpy).toBeNull();

    const verifiedZeroFees = evaluateLocalResaleCostScenario({
      ...baseValidInput,
      buyerJapanShippingJpy: 0,
      pickupTravelCostJpy: 0,
      taxesPaymentAndReturnReserveJpy: 0,
    });
    expect(verifiedZeroFees.status).toBe("ready");
    expect(verifiedZeroFees.base.conservativeContributionJpy).toBe(1_900);

    const doubleCountedShipping = evaluateLocalResaleCostScenario({
      ...baseValidInput,
      japanPriceIncludesShipping: true,
      buyerJapanShippingJpy: 750,
    });
    expect(doubleCountedShipping.status).toBe("needs_facts");
    expect(doubleCountedShipping.missingFacts).toContain("shipping_double_counted");
  });

  it("allocates batch international shipping without allowing partner advance ratio to alter economic cost", () => {
    const wang50 = evaluateLocalResaleCostScenario({
      ...baseValidInput,
      allocatedPackagingAndIntlShippingJpy: null,
      batchAllocation: {
        batchTotalPackagingAndIntlShippingJpy: 4_800,
        allocationBasis: "weight",
        itemWeightOrShare: 250,
        batchTotalWeightOrShare: 1_000,
        partnerAdvanceRatio: 0.5,
      },
    });
    const wang100 = evaluateLocalResaleCostScenario({
      ...baseValidInput,
      allocatedPackagingAndIntlShippingJpy: null,
      batchAllocation: {
        batchTotalPackagingAndIntlShippingJpy: 4_800,
        allocationBasis: "weight",
        itemWeightOrShare: 250,
        batchTotalWeightOrShare: 1_000,
        partnerAdvanceRatio: 1.0,
      },
    });

    expect(wang50.status).toBe("ready");
    expect(wang50.allocatedPackagingAndIntlShippingJpy).toBe(1_200);
    expect(wang50.base.conservativeContributionJpy).toBe(850);
    expect(wang100.base.conservativeContributionJpy).toBe(
      wang50.base.conservativeContributionJpy,
    );
    expect(wang50.economicCostUnchangedByPartnerSplit).toBe(true);
  });

  it("disables resale calculation cleanly when China source is off and marks E3 as listing simulation only", () => {
    const chinaOff = evaluateLocalResaleCostScenario({
      ...baseValidInput,
      chinaSourceEnabled: false,
    });
    expect(chinaOff.status).toBe("china_source_disabled");
    expect(chinaOff.profitClaimAllowed).toBe(false);
    expect(chinaOff.base.conservativeContributionJpy).toBeNull();

    const listingOnly = evaluateLocalResaleCostScenario({
      ...baseValidInput,
      chinaEvidenceTier: "E3",
    });
    expect(listingOnly.status).toBe("ready");
    expect(listingOnly.scenarioKind).toBe("listing_simulation_only");
    expect(listingOnly.profitClaimAllowed).toBe(false);

    // Default env switches keep chinaSourceEnabled=false
    const switches = marketValuationSwitchesFromEnv({});
    expect(switches.chinaSourceEnabled).toBe(false);
    expect(switches.shadowMode).toBe(true);
  });
});
