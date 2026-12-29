import { describe, expect, it, vi } from "vitest";
import { MonitoringConfigController } from "./monitoring-config.controller.js";
import { MonitoringConfigService } from "./monitoring-config.service.js";

describe("K17 MonitoringConfigService & Controller: candidate-only accessory relations & budget-neutral search gain", () => {
  it("stores candidate-only accessory relations, enforces version incompatibility & human review", () => {
    const service = new MonitoringConfigService({} as never);
    const controller = new MonitoringConfigController(service);

    const evalRes = controller.evaluateAccessoryCandidates({
      listings: [
        {
          listingId: "item-1",
          physicalUnitGroupId: "unit-1",
          productKey: "kr_kuuga_belt",
          editionLine: "csm",
          titleRaw: "CSM アークル 説明書 台座",
          mentionedIncludedParts: ["説明書", "台座"],
          mentionedMissingParts: [],
        },
        {
          listingId: "item-2",
          physicalUnitGroupId: "unit-2",
          productKey: "kr_kuuga_belt",
          editionLine: "csm",
          titleRaw: "CSM アークル 台座欠品",
          mentionedIncludedParts: ["説明書"],
          mentionedMissingParts: ["台座"],
        },
        {
          listingId: "item-3",
          physicalUnitGroupId: "unit-3",
          productKey: "kr_kuuga_belt",
          editionLine: "csm",
          titleRaw: "CSM アークル 説明書 台座",
          mentionedIncludedParts: ["説明書", "台座"],
          mentionedMissingParts: [],
        },
      ],
      compatibilityCheck: {
        sourceProductKey: "kr_kuuga_belt",
        sourceEditionLine: "dx",
        targetProductKey: "kr_kuuga_belt",
        targetEditionLine: "csm",
        partName: "ベルト帯",
      },
      missingPartCheck: {
        listing: {
          listingId: "item-missing",
          productKey: "kr_kuuga_belt",
          editionLine: "csm",
          titleRaw: "CSM アークル 台座欠品",
          hasMainBody: true,
          mentionedIncludedParts: ["説明書"],
          mentionedMissingParts: ["台座"],
        },
        proposedComplementaryPart: {
          partName: "台座",
          donorProductKey: "kr_kuuga_belt",
          donorEditionLine: "dx",
          humanApprovedRelation: true,
        },
      },
    });

    expect(evalRes.candidateOnly).toBe(true);
    expect(evalRes.shadowOnly).toBe(true);
    expect(evalRes.compatibility?.compatible).toBe(false);
    expect(evalRes.compatibility?.reason).toBe("edition_incompatible");
    expect(evalRes.missingPartGuard?.allowRecommendAsComplete).toBe(false);
    expect(evalRes.missingPartGuard?.allowRecommendComplementaryPart).toBe(false);
    expect(evalRes.candidates.length).toBeGreaterThan(0);

    const targetId = evalRes.candidates[0]!.candidateId;
    const reviewed = controller.reviewAccessoryCandidate(targetId, {
      accountId: "wang",
      status: "approved",
      reason: "人工对照官方说明书确认",
    });
    expect(reviewed.verificationStatus).toBe("approved");
    expect(reviewed.reviewedBy).toBe("wang");
  });

  it("plans strictly budget-neutral search swaps respecting site throttling and auto-stops zero-lift experiments", async () => {
    const prisma = {
      monitoringKeyword: {
        findMany: vi.fn().mockResolvedValue(
          Array.from({ length: 20 }, (_, i) => ({
            id: `kw-${i + 1}`,
            keyword: `仮面ライダー 词条${i + 1}`,
            sourceKeys: ["mercari", "surugaya"],
          })),
        ),
      },
      source: {
        findMany: vi.fn().mockResolvedValue([
          { key: "mercari", enabled: true, rateLimitMs: 3000 },
          { key: "surugaya", enabled: true, rateLimitMs: 30000 }, // throttled
        ]),
      },
    };
    const service = new MonitoringConfigService(prisma as never);
    const controller = new MonitoringConfigController(service);

    const plan = await controller.planSearchExperiments({
      candidates: [
        {
          candidateId: "cand-homonym",
          term: "ドライブ",
          normalizedTerm: "ドライブ",
          originKind: "abbreviation",
          candidateOnly: true,
          humanApproved: true,
        },
        {
          candidateId: "cand-valid",
          term: "仮面ライダー デルタギア",
          normalizedTerm: "仮面ライダー デルタギア",
          originKind: "katakana",
          candidateOnly: true,
          humanApproved: true,
        },
      ],
    });

    expect(plan.baselineTotalQuota).toBe(20);
    expect(plan.totalPlannedQuota).toBe(20);
    expect(plan.netQuotaIncrease).toBe(0);
    expect(plan.maxExperimentSlots).toBe(1); // 5% of 20 = 1
    expect(plan.swaps).toHaveLength(1);
    expect(plan.swaps[0]?.allowedSourceKeys).toEqual(["mercari"]);
    expect(plan.swaps[0]?.skippedThrottledSites).toEqual(["surugaya"]);
    expect(plan.rejectedCandidates[0]?.rejectionReason).toBe(
      "homonym_different_object_risk",
    );

    const evalResult = controller.evaluateSearchExperiments({
      experimentId: "exp-zero-lift",
      experimentTerm: "仮面ライダー デルタギア",
      replacedBaselineKeyword: "kw-1",
      experimentSearchesExecuted: 40,
      experimentHits: [
        { itemId: "x1", isValidTokusatsuItem: true, alreadyDiscoveredByBaseline: true },
      ],
      baselineSearchesExecuted: 40,
      baselineHits: [
        { itemId: "b1", isValidTokusatsuItem: true, alreadyDiscoveredByBaseline: false },
        { itemId: "b2", isValidTokusatsuItem: true, alreadyDiscoveredByBaseline: false },
      ],
    });
    expect(evalResult.autoStopped).toBe(true);
    expect(evalResult.restoreBaselineSlot).toBe(true);
    expect(evalResult.liftPer100Searches).toBeLessThanOrEqual(0);

    const status = controller.k17Status();
    expect(status.experiments).toHaveLength(1);
    expect(status.experiments[0]?.status).toBe("auto_stopped");
  });
});
