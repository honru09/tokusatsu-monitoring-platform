import { describe, expect, it, vi } from "vitest";
import {
  generateTruthEvaluationReport,
  runBlindTopKEvaluation,
} from "./truth-evaluation.service.js";

describe("K14 truth-evaluation.service", () => {
  it("produces full K14 report with cluster isolation, insufficient-sample gate, high-score bias detection, and unsold batch protection", async () => {
    const asOf = new Date("2026-12-29T12:00:00Z");
    const prismaMock = {
      item: { findMany: vi.fn().mockResolvedValue([]) },
      manualReview: { findMany: vi.fn().mockResolvedValue([]) },
      inventoryOrder: { findMany: vi.fn().mockResolvedValue([]) },
    };

    const report = await generateTruthEvaluationReport({
      prismaClient: prismaMock,
      asOf,
      isolateByProductModel: true,
      explicitLabels: Array.from({ length: 40 }, (_, idx) => ({
        labelId: `lbl-${idx}`,
        itemId: `item-${idx}`,
        physicalUnitGroupId: `unit-${idx}`,
        productModelKey: `model-${idx % 12}`,
        sourceKey: idx % 2 === 0 ? "mercari" : "yahoo_auctions",
        field: "version",
        predictedValue: "csm",
        groundTruthValue: "csm",
        annotatorId: "wang",
        labeledAt: "2026-12-28T10:00:00Z",
      })),
      explicitPool: [
        {
          itemId: "top-1",
          physicalUnitGroupId: "unit-1",
          sourceKey: "mercari",
          detectedAt: "2026-12-29T10:00:00Z",
          score: 92,
          poolDisposition: "shown_top_k",
          samplingProbability: 1,
          audited: true,
          humanConfirmedGood: true,
        },
        {
          itemId: "rej-1",
          physicalUnitGroupId: "unit-2",
          sourceKey: "mercari",
          detectedAt: "2026-12-29T10:00:00Z",
          score: 20,
          poolDisposition: "rejected_by_filter",
          samplingProbability: 0.25,
          audited: false,
          humanConfirmedGood: null,
        },
      ],
      explicitBatches: [
        {
          batchId: "b-unsold",
          sourceKey: "mercari",
          purchasedAt: "2026-12-20T00:00:00Z",
          purchaseCostJpy: 15000,
          initialQuantity: 3,
          soldQuantity: 0,
          remainingQuantity: 3,
          realizedSalesJpy: 0,
          unsoldAskingPriceJpy: 25000,
        },
      ],
    });

    expect(report.partition.physicalClusterLeakCount).toBe(0);
    expect(report.partition.sameModelOverlapCount).toBe(0);
    expect(report.partition.frozenIsolationVerified).toBe(true);
    // Only ~10 frozen samples < 149 required -> MUST report insufficient_sample
    expect(report.fieldConfidenceBounds[0]!.status).toBe("insufficient_sample");
    expect(report.fieldConfidenceBounds[0]!.meetsThreshold).toBe(false);
    // High-score-only bias flagged because rej-1 was not audited
    expect(report.candidatePool.highScoreOnlyBiasDetected).toBe(true);
    // Unsold batch must NOT count asking price as revenue
    expect(report.batchRealization.days30.realizedRevenueJpy).toBe(0);
    expect(report.batchRealization.days30.unsoldCapitalTiedUpJpy).toBe(15000);
    expect(
      report.batchRealization.days30.unsoldAskingPriceExcludedFromRevenueJpy,
    ).toBe(25000);
  });

  it("handles empty candidate pool and empty blind eval without divide-by-zero", async () => {
    const prismaMock = {
      item: { findMany: vi.fn().mockResolvedValue([]) },
      manualReview: { findMany: vi.fn().mockResolvedValue([]) },
      inventoryOrder: { findMany: vi.fn().mockResolvedValue([]) },
    };
    const report = await generateTruthEvaluationReport({
      prismaClient: prismaMock,
      asOf: new Date("2026-12-29T12:00:00Z"),
    });
    expect(report.candidatePool.status).toBe("no_candidates");
    expect(report.candidatePool.naivePrecision).toBeNull();
    expect(report.humanMinutes.validCandidatesPerHour).toBeNull();

    const blind = runBlindTopKEvaluation({
      packetId: "empty-blind",
      asOf: "2026-12-29T12:00:00Z",
      board: "japan_value",
      baselineTopK: [],
      challengerTopK: [],
      grades: {},
    });
    expect(blind.scored?.baseline.hitRate).toBeNull();
    expect(blind.scored?.challenger.hitRate).toBeNull();
  });
});
