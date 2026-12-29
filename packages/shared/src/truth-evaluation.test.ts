import { describe, expect, it } from "vitest";
import {
  assertFrozenSetIsolation,
  computeHumanMinutesMetrics,
  computeOneSidedBinomialLowerBound,
  consolidateTruthLabelsByPhysicalCluster,
  createBlindEvalPacket,
  evaluateProcurementBatchRealization,
  partitionTruthSetByPhysicalCluster,
  reconstructAndEvaluateCandidatePool,
  scoreBlindEvalPacket,
  type CandidatePoolRecord,
  type TruthLabelInput,
} from "./truth-evaluation.js";

describe("K14 truth set & experiment evaluation core", () => {
  it("computes exact one-sided 95% binomial lower bounds including zero-error boundaries (149/299/598) and 0-trial safety", () => {
    // 0 trials -> no division by zero, insufficient_sample
    const zero = computeOneSidedBinomialLowerBound({
      field: "version",
      successes: 0,
      trials: 0,
    });
    expect(zero.lowerBound).toBeNull();
    expect(zero.pointEstimate).toBeNull();
    expect(zero.status).toBe("insufficient_sample");
    expect(zero.meetsThreshold).toBe(false);

    // 98% target: n=148 fails, n=149 passes (0.05^(1/149) ~= 0.98009)
    const n148 = computeOneSidedBinomialLowerBound({
      field: "version",
      successes: 148,
      trials: 148,
      targetThreshold: 0.98,
    });
    expect(n148.meetsThreshold).toBe(false);
    expect(n148.status).toBe("insufficient_sample");

    const n149 = computeOneSidedBinomialLowerBound({
      field: "version",
      successes: 149,
      trials: 149,
      targetThreshold: 0.98,
    });
    expect(n149.meetsThreshold).toBe(true);
    expect(n149.status).toBe("passed");
    expect(n149.lowerBound!).toBeGreaterThanOrEqual(0.98);

    // 99% target: n=298 fails, n=299 passes
    expect(
      computeOneSidedBinomialLowerBound({
        field: "accessories",
        successes: 298,
        trials: 298,
        targetThreshold: 0.99,
      }).meetsThreshold,
    ).toBe(false);
    expect(
      computeOneSidedBinomialLowerBound({
        field: "accessories",
        successes: 299,
        trials: 299,
        targetThreshold: 0.99,
      }).meetsThreshold,
    ).toBe(true);

    // 99.5% auto-link target: n=597 fails, n=598 passes
    expect(
      computeOneSidedBinomialLowerBound({
        field: "auto_link",
        successes: 597,
        trials: 597,
        targetThreshold: 0.995,
      }).meetsThreshold,
    ).toBe(false);
    expect(
      computeOneSidedBinomialLowerBound({
        field: "auto_link",
        successes: 598,
        trials: 598,
        targetThreshold: 0.995,
      }).meetsThreshold,
    ).toBe(true);

    // Non-zero error case (148/150): Clopper-Pearson lower bound < 0.98
    const withErrors = computeOneSidedBinomialLowerBound({
      field: "version",
      successes: 148,
      trials: 150,
      targetThreshold: 0.98,
    });
    expect(withErrors.meetsThreshold).toBe(false);
    expect(withErrors.status).toBe("below_threshold");
    expect(withErrors.lowerBound!).toBeGreaterThan(0.95);
    expect(withErrors.lowerBound!).toBeLessThan(0.98);
  });

  it("collapses duplicate listings & duplicate labels, arbitrates dual-annotator conflicts, prevents cluster & same-model leakage, and guards frozen set", () => {
    const rawLabels: TruthLabelInput[] = [
      // Same physical unit across 2 cross-platform listings + repeated label by wang
      {
        labelId: "l1",
        itemId: "item-a1",
        physicalUnitGroupId: "unit-1",
        productModelKey: "model-csm-faiz",
        sourceKey: "mercari",
        field: "version",
        predictedValue: "csm",
        groundTruthValue: "csm",
        annotatorId: "wang",
        labeledAt: "2026-12-28T01:00:00Z",
      },
      {
        labelId: "l2",
        itemId: "item-a2",
        physicalUnitGroupId: "unit-1",
        productModelKey: "model-csm-faiz",
        sourceKey: "rakuma",
        field: "version",
        predictedValue: "csm",
        groundTruthValue: "csm",
        annotatorId: "wang",
        labeledAt: "2026-12-28T02:00:00Z",
      },
      // Dual annotator disagreement on unit-2
      {
        labelId: "l3",
        itemId: "item-b1",
        physicalUnitGroupId: "unit-2",
        productModelKey: "model-csm-faiz",
        sourceKey: "mercari",
        field: "version",
        predictedValue: "dx",
        groundTruthValue: "dx",
        annotatorId: "wang",
        labeledAt: "2026-12-28T03:00:00Z",
      },
      {
        labelId: "l4",
        itemId: "item-b1",
        physicalUnitGroupId: "unit-2",
        productModelKey: "model-csm-faiz",
        sourceKey: "mercari",
        field: "version",
        predictedValue: "dx",
        groundTruthValue: "csm",
        annotatorId: "long",
        labeledAt: "2026-12-28T03:05:00Z",
      },
      // Additional independent units across distinct models
      ...Array.from({ length: 18 }, (_, idx) => ({
        labelId: `l-extra-${idx}`,
        itemId: `item-extra-${idx}`,
        physicalUnitGroupId: `unit-extra-${idx}`,
        productModelKey: `model-${idx % 6}`,
        sourceKey: idx % 2 === 0 ? "yahoo_auctions" : "mercari",
        field: "version",
        predictedValue: "shf_shinkocchou",
        groundTruthValue: "shf_shinkocchou",
        annotatorId: "wang",
        labeledAt: "2026-12-28T04:00:00Z",
      })),
    ];

    const cons = consolidateTruthLabelsByPhysicalCluster(rawLabels);
    expect(cons.duplicateListingsCollapsed).toBe(1);
    expect(cons.duplicateLabelsCollapsed).toBe(1);
    expect(cons.disputedCount).toBe(1);
    expect(cons.consolidated).toHaveLength(20); // 20 independent physical units, NOT 22 raw labels

    // Physical-unit partition: 0 physical cluster leakage, detects same-model overlap
    const unitSplit = partitionTruthSetByPhysicalCluster(cons.consolidated, {
      isolateByProductModel: false,
    });
    expect(unitSplit.physicalClusterLeakCount).toBe(0);

    // Product-model isolated partition: 0 same-model leakage into frozen set
    const modelSplit = partitionTruthSetByPhysicalCluster(cons.consolidated, {
      isolateByProductModel: true,
    });
    expect(modelSplit.physicalClusterLeakCount).toBe(0);
    expect(modelSplit.sameModelOverlapCount).toBe(0);

    // Frozen set isolation guard catches leaked cluster ID
    const frozenIds = new Set(modelSplit.frozen.map((r) => r.physicalUnitGroupId));
    const sampleFrozenId = [...frozenIds][0];
    if (sampleFrozenId) {
      const leakCheck = assertFrozenSetIsolation({
        frozenClusterIds: frozenIds,
        tuningOrTrainingClusterIds: [
          ...modelSplit.dev.map((r) => r.physicalUnitGroupId),
          sampleFrozenId,
        ],
      });
      expect(leakCheck.isolated).toBe(false);
      expect(leakCheck.leakedClusterIds).toEqual([sampleFrozenId]);
    }
  });

  it("reconstructs point-in-time candidate pool, catches high-score-only bias, computes IPW recall, and avoids divide-by-zero on empty pools", () => {
    const asOf = new Date("2026-12-29T12:00:00Z");

    // Empty candidate pool -> no divide-by-zero
    const emptyEval = reconstructAndEvaluateCandidatePool([], asOf);
    expect(emptyEval.status).toBe("no_candidates");
    expect(emptyEval.naivePrecision).toBeNull();
    expect(emptyEval.ipwEstimatedRecall).toBeNull();

    // High-score-only bias (rejected samples exist but 0 audited)
    const biasedPool: CandidatePoolRecord[] = [
      {
        itemId: "s1",
        physicalUnitGroupId: "u1",
        sourceKey: "mercari",
        detectedAt: "2026-12-29T10:00:00Z",
        score: 90,
        poolDisposition: "shown_top_k",
        samplingProbability: 1,
        audited: true,
        humanConfirmedGood: true,
      },
      {
        itemId: "r1",
        physicalUnitGroupId: "u2",
        sourceKey: "mercari",
        detectedAt: "2026-12-29T10:00:00Z",
        score: 30,
        poolDisposition: "rejected_by_filter",
        rejectionReason: "below_threshold",
        samplingProbability: 0.25,
        audited: false,
        humanConfirmedGood: null,
      },
      // Future item after asOf -> must be excluded
      {
        itemId: "future-1",
        physicalUnitGroupId: "u3",
        sourceKey: "mercari",
        detectedAt: "2026-12-29T14:00:00Z",
        score: 95,
        poolDisposition: "shown_top_k",
        samplingProbability: 1,
        audited: true,
        humanConfirmedGood: true,
      },
    ];
    const biasedEval = reconstructAndEvaluateCandidatePool(biasedPool, asOf);
    expect(biasedEval.excludedFutureCandidates).toBe(1);
    expect(biasedEval.highScoreOnlyBiasDetected).toBe(true);
    expect(biasedEval.status).toBe("biased_sampling");
    expect(biasedEval.ipwEstimatedRecall).toBeNull();

    // Stratified sampling with audited rejected sample (p=0.25 -> weight 4)
    const unbiasedPool: CandidatePoolRecord[] = [
      biasedPool[0]!,
      { ...biasedPool[1]!, audited: true, humanConfirmedGood: true },
    ];
    const unbiasedEval = reconstructAndEvaluateCandidatePool(unbiasedPool, asOf);
    expect(unbiasedEval.highScoreOnlyBiasDetected).toBe(false);
    expect(unbiasedEval.status).toBe("ready");
    expect(unbiasedEval.ipwEstimatedMissedGoodCount).toBe(4);
    expect(unbiasedEval.ipwEstimatedTrueGoodCount).toBe(5);
    expect(unbiasedEval.ipwEstimatedRecall).toBeCloseTo(0.2, 6);
  });

  it("runs blind A/B top-20 evaluation without counting unreviewed as bad and tracks human minutes safely", () => {
    const packet = createBlindEvalPacket({
      packetId: "pkt-2026-12-29",
      asOf: "2026-12-29T12:00:00Z",
      board: "japan_value",
      targetTopK: 20,
      baselineTopK: [
        { itemId: "a", physicalUnitGroupId: "ua", titleRaw: "A", rank: 1, board: "japan_value" },
        { itemId: "b", physicalUnitGroupId: "ub", titleRaw: "B", rank: 2, board: "japan_value" },
      ],
      challengerTopK: [
        { itemId: "a", physicalUnitGroupId: "ua", titleRaw: "A", rank: 1, board: "japan_value" },
        { itemId: "c", physicalUnitGroupId: "uc", titleRaw: "C", rank: 2, board: "japan_value" },
      ],
    });
    expect(packet.strategyHidden).toBe(true);
    expect(packet.items).toHaveLength(3);

    const blindA = packet.items.find((i) => i.itemId === "a")!.blindId;
    const blindB = packet.items.find((i) => i.itemId === "b")!.blindId;
    const blindC = packet.items.find((i) => i.itemId === "c")!.blindId;

    const scored = scoreBlindEvalPacket(packet, {
      [blindA]: "approved",
      [blindB]: "unreviewed", // must NOT count as bad
      [blindC]: "approved",
    });
    expect(scored.baseline.reviewedCount).toBe(1);
    expect(scored.baseline.unreviewedCount).toBe(1);
    expect(scored.baseline.hitRate).toBe(1);
    expect(scored.baseline.missedHighValueCount).toBe(1); // missed C
    expect(scored.challenger.approvedCount).toBe(2);
    expect(scored.challenger.missedHighValueCount).toBe(0);

    // Empty packet -> no divide-by-zero
    const emptyPacket = createBlindEvalPacket({
      packetId: "empty",
      asOf: "2026-12-29T12:00:00Z",
      board: "japan_value",
      baselineTopK: [],
      challengerTopK: [],
    });
    const emptyScore = scoreBlindEvalPacket(emptyPacket, {});
    expect(emptyScore.baseline.hitRate).toBeNull();
    expect(emptyScore.challenger.hitRate).toBeNull();

    // Human minutes with zero activity -> no divide-by-zero
    const zeroMinutes = computeHumanMinutesMetrics({
      confirmedIndependentUnits: 0,
      activeReviewMinutes: 0,
      correctionMinutes: 0,
      maintenanceMinutes: 0,
      baselineMinutesForSameVolume: 0,
      itemsAuditedCount: 0,
    });
    expect(zeroMinutes.validCandidatesPerHour).toBeNull();
    expect(zeroMinutes.minutesPer100Items).toBeNull();
  });

  it("never counts unsold batches or asking prices as realized revenue and never double-counts payer splits", () => {
    const asOf = new Date("2026-12-29T12:00:00Z");
    const report = evaluateProcurementBatchRealization(
      [
        {
          batchId: "batch-unsold",
          sourceKey: "mercari",
          purchasedAt: "2026-12-20T00:00:00Z",
          purchaseCostJpy: 12000,
          initialQuantity: 2,
          soldQuantity: 0,
          remainingQuantity: 2,
          realizedSalesJpy: 20000, // even if stale/erroneous value passed, soldQuantity=0 => 0 revenue!
          unsoldAskingPriceJpy: 18000,
          payerSplit: { wang: 8000, long: 4000 },
        },
        // Duplicate batchId (e.g. from partner split join) must NOT double-count
        {
          batchId: "batch-unsold",
          sourceKey: "mercari",
          purchasedAt: "2026-12-20T00:00:00Z",
          purchaseCostJpy: 12000,
          initialQuantity: 2,
          soldQuantity: 0,
          remainingQuantity: 2,
          realizedSalesJpy: 0,
          unsoldAskingPriceJpy: 18000,
        },
        {
          batchId: "batch-partial",
          sourceKey: "yahoo_auctions",
          purchasedAt: "2026-12-15T00:00:00Z",
          purchaseCostJpy: 10000,
          initialQuantity: 2,
          soldQuantity: 1,
          remainingQuantity: 1,
          realizedSalesJpy: 8500,
          unsoldAskingPriceJpy: 9000,
          returnLossJpy: 500,
        },
      ],
      { windowDays: 30, asOf },
    );

    expect(report.batchCount).toBe(2);
    expect(report.unsoldBatchCount).toBe(1);
    expect(report.soldOrPartialBatchCount).toBe(1);
    expect(report.realizedRevenueJpy).toBe(8500);
    expect(report.realizedCostOfGoodsSoldJpy).toBe(5000);
    expect(report.realizedContributionJpy).toBe(3000); // 8500 - 5000 - 500
    expect(report.unsoldCapitalTiedUpJpy).toBe(17000); // 12000 + 5000 remaining
    expect(report.unsoldAskingPriceExcludedFromRevenueJpy).toBe(27000);
  });
});
