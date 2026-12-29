import { describe, expect, it, vi } from "vitest";
import { AnalysisService } from "./analysis.service.js";

describe("K14 AnalysisService truth evaluation & blind eval endpoints", () => {
  it("runs truthEvaluationReport and blindTopKEvaluation strictly locally with ZERO AI calls", async () => {
    const gateway = { executeJson: vi.fn() };
    const productAi = { execute: vi.fn() };
    const prisma = {
      item: { findMany: vi.fn().mockResolvedValue([]) },
      manualReview: { findMany: vi.fn().mockResolvedValue([]) },
      inventoryOrder: { findMany: vi.fn().mockResolvedValue([]) },
    };

    const service = new AnalysisService(
      prisma as never,
      gateway as never,
      productAi as never,
    );

    const report = await service.truthEvaluationReport({
      asOf: "2026-12-29T12:00:00Z",
      isolateByProductModel: true,
    });
    expect(report.contractVersion).toBe("k14-v1");
    expect(report.candidatePool.status).toBe("no_candidates");
    expect(report.fieldConfidenceBounds[0]?.status).toBe("insufficient_sample");
    expect(gateway.executeJson).not.toHaveBeenCalled();
    expect(productAi.execute).not.toHaveBeenCalled();

    const blind = await service.blindTopKEvaluation({
      packetId: "pkt-api-1",
      asOf: "2026-12-29T12:00:00Z",
      board: "japan_value",
      baselineTopK: [
        { itemId: "i1", physicalUnitGroupId: "u1", titleRaw: "A", rank: 1, board: "japan_value" },
      ],
      challengerTopK: [
        { itemId: "i2", physicalUnitGroupId: "u2", titleRaw: "B", rank: 1, board: "japan_value" },
      ],
    });
    expect(blind.packet.strategyHidden).toBe(true);
    expect(blind.packet.items).toHaveLength(2);
    expect(gateway.executeJson).not.toHaveBeenCalled();
  });
});
