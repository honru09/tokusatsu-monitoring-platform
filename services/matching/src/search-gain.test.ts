import { describe, expect, it } from "vitest";
import {
  detectHomonymConflict,
  evaluateSearchExperimentGain,
  filterSearchTermCandidates,
  planBudgetNeutralSearchExperiments,
  searchGainConfigFromEnv,
  type BaselineKeywordSlot,
  type CandidateSearchTerm,
} from "./search-gain.js";

function makeBaselineSlots(count: number): BaselineKeywordSlot[] {
  return Array.from({ length: count }, (_, idx) => ({
    keywordId: `kw-${idx + 1}`,
    keyword:
      idx === 0
        ? "仮面ライダー S.H.Figuarts 真骨彫"
        : `仮面ライダー 変身ベルト 词条${idx + 1}`,
    sourceKeys: ["mercari", "yahoo_auctions", "surugaya"],
    historicalNetValidPer100: (idx + 1) * 2,
  }));
}

describe("K17 search gain experiments: synonym dedup, homonym guard, fixed budget, site throttle & auto-stop", () => {
  it("rejects synonym duplicates and homonym / different-object collisions", () => {
    expect(detectHomonymConflict("ゼロ").ambiguous).toBe(true);
    expect(detectHomonymConflict("ドライブ").ambiguous).toBe(true);
    expect(detectHomonymConflict("セイバー").ambiguous).toBe(true);
    expect(detectHomonymConflict("仮面ライダー ゼロノス 変身ベルト").ambiguous).toBe(
      false,
    );

    const candidates: CandidateSearchTerm[] = [
      {
        candidateId: "c-syn",
        term: "假面骑士 SHF 真骨雕", // synonym duplicate of baseline "仮面ライダー S.H.Figuarts 真骨彫"
        normalizedTerm: "假面骑士 shf 真骨雕",
        originKind: "cross_language",
        candidateOnly: true,
        humanApproved: true,
      },
      {
        candidateId: "c-hom",
        term: "ゼロ", // homonym collision across Ultraman Zero & Kamen Rider Zero-One/Zeronos
        normalizedTerm: "ゼロ",
        originKind: "abbreviation",
        candidateOnly: true,
        humanApproved: true,
      },
      {
        candidateId: "c-unapproved",
        term: "仮面ライダー ファイズギア デルタ",
        normalizedTerm: "仮面ライダー ファイズギア デルタ",
        originKind: "katakana",
        candidateOnly: true,
        humanApproved: false,
      },
      {
        candidateId: "c-valid",
        term: "仮面ライダー デルタギア 変身ベルト",
        normalizedTerm: "仮面ライダー デルタギア 変身ベルト",
        originKind: "katakana",
        candidateOnly: true,
        humanApproved: true,
      },
    ];

    const filtered = filterSearchTermCandidates({
      candidates,
      existingBaselineKeywords: ["仮面ライダー S.H.Figuarts 真骨彫"],
      requireHumanApproval: true,
    });

    expect(filtered.accepted.map((a) => a.candidate.candidateId)).toEqual([
      "c-valid",
    ]);
    const reasons = new Map(
      filtered.rejected.map((r) => [r.candidate.candidateId, r.rejectionReason]),
    );
    expect(reasons.get("c-syn")).toBe("synonym_duplicate");
    expect(reasons.get("c-hom")).toBe("homonym_different_object_risk");
    expect(reasons.get("c-unapproved")).toBe("unapproved_candidate");
  });

  it("enforces fixed crawl quota (<=5% 1-for-1 replacement, zero net increase) and respects single-site throttling", () => {
    const baseline = makeBaselineSlots(40); // 5% ceiling = max 2 experiment slots
    const candidates: CandidateSearchTerm[] = [
      {
        candidateId: "exp-1",
        term: "仮面ライダー デルタギア 変身ベルト",
        normalizedTerm: "仮面ライダー デルタギア 変身ベルト",
        originKind: "katakana",
        sourceKeys: ["mercari", "surugaya"],
        candidateOnly: true,
        humanApproved: true,
      },
      {
        candidateId: "exp-2",
        term: "仮面ライダー カイザギア 変身ベルト",
        normalizedTerm: "仮面ライダー カイザギア 変身ベルト",
        originKind: "katakana",
        sourceKeys: ["mercari", "surugaya"],
        candidateOnly: true,
        humanApproved: true,
      },
      {
        candidateId: "exp-3",
        term: "仮面ライダー サイガドライバー",
        normalizedTerm: "仮面ライダー サイガドライバー",
        originKind: "katakana",
        sourceKeys: ["mercari", "surugaya"],
        candidateOnly: true,
        humanApproved: true,
      },
    ];

    const plan = planBudgetNeutralSearchExperiments({
      baselineSlots: baseline,
      candidates,
      siteThrottleStatuses: [
        { sourceKey: "mercari", throttled: false, crawlDelayMs: 3000 },
        {
          sourceKey: "surugaya",
          throttled: true,
          crawlDelayMs: 30000,
          reason: "surugaya_crawl_delay_30s",
        },
      ],
      requireHumanApproval: true,
      config: searchGainConfigFromEnv({
        SEARCH_GAIN_EXPERIMENTS_ENABLED: "true",
        SEARCH_GAIN_EXPERIMENTS_SHADOW: "true",
        SEARCH_EXPERIMENT_MAX_BUDGET_SHARE: "0.05",
      }),
    });

    expect(plan.baselineTotalQuota).toBe(40);
    expect(plan.totalPlannedQuota).toBe(40);
    expect(plan.netQuotaIncrease).toBe(0);
    expect(plan.maxExperimentSlots).toBe(2);
    expect(plan.allocatedExperimentSlots).toBe(2);
    // Throttled surugaya must be skipped from experiment execution
    for (const swap of plan.swaps) {
      expect(swap.allowedSourceKeys).toEqual(["mercari"]);
      expect(swap.skippedThrottledSites).toEqual(["surugaya"]);
    }
    // Lowest-efficiency baseline keywords replaced first
    expect(plan.swaps[0]?.replacedBaselineKeywordId).toBe("kw-1");
    expect(plan.swaps[1]?.replacedBaselineKeywordId).toBe("kw-2");
  });

  it("compares net new independent valid supply per 100 searches and auto-stops experiments with no lift", () => {
    // No-lift experiment (only 2 net new independent valid items in 50 searches = 4/100 vs baseline 10/100)
    const noLift = evaluateSearchExperimentGain({
      experimentId: "exp-1",
      experimentTerm: "仮面ライダー デルタギア",
      replacedBaselineKeyword: "kw-1",
      experimentSearchesExecuted: 50,
      experimentHits: [
        { itemId: "a1", physicalUnitGroupId: "u1", isValidTokusatsuItem: true, alreadyDiscoveredByBaseline: false },
        { itemId: "a1-dup", physicalUnitGroupId: "u1", isValidTokusatsuItem: true, alreadyDiscoveredByBaseline: false }, // same physical unit -> deduped!
        { itemId: "a2", physicalUnitGroupId: "u2", isValidTokusatsuItem: true, alreadyDiscoveredByBaseline: false },
        { itemId: "a3", physicalUnitGroupId: "u3", isValidTokusatsuItem: true, alreadyDiscoveredByBaseline: true },
        { itemId: "noise", isValidTokusatsuItem: false, alreadyDiscoveredByBaseline: false },
      ],
      baselineSearchesExecuted: 50,
      baselineHits: [
        { itemId: "b1", physicalUnitGroupId: "ub1", isValidTokusatsuItem: true, alreadyDiscoveredByBaseline: false },
        { itemId: "b2", physicalUnitGroupId: "ub2", isValidTokusatsuItem: true, alreadyDiscoveredByBaseline: false },
        { itemId: "b3", physicalUnitGroupId: "ub3", isValidTokusatsuItem: true, alreadyDiscoveredByBaseline: false },
        { itemId: "b4", physicalUnitGroupId: "ub4", isValidTokusatsuItem: true, alreadyDiscoveredByBaseline: false },
        { itemId: "b5", physicalUnitGroupId: "ub5", isValidTokusatsuItem: true, alreadyDiscoveredByBaseline: false },
      ],
    });
    expect(noLift.experimentNetNewIndependentValid).toBe(2);
    expect(noLift.experimentNetNewPer100Searches).toBe(4);
    expect(noLift.baselineValidPer100Searches).toBe(10);
    expect(noLift.liftPer100Searches).toBe(-6);
    expect(noLift.status).toBe("auto_stopped");
    expect(noLift.autoStopped).toBe(true);
    expect(noLift.restoreBaselineSlot).toBe(true);

    // Positive-lift experiment (8 net new / 50 = 16/100 vs baseline 6/100)
    const positive = evaluateSearchExperimentGain({
      experimentId: "exp-2",
      experimentTerm: "仮面ライダー カイザギア",
      replacedBaselineKeyword: "kw-2",
      experimentSearchesExecuted: 50,
      experimentHits: Array.from({ length: 8 }, (_, idx) => ({
        itemId: `p-${idx}`,
        physicalUnitGroupId: `pu-${idx}`,
        isValidTokusatsuItem: true,
        alreadyDiscoveredByBaseline: false,
      })),
      baselineSearchesExecuted: 50,
      baselineHits: Array.from({ length: 3 }, (_, idx) => ({
        itemId: `b-${idx}`,
        physicalUnitGroupId: `bu-${idx}`,
        isValidTokusatsuItem: true,
        alreadyDiscoveredByBaseline: false,
      })),
    });
    expect(positive.experimentNetNewPer100Searches).toBe(16);
    expect(positive.liftPer100Searches).toBe(10);
    expect(positive.status).toBe("positive_lift_keep");
    expect(positive.autoStopped).toBe(false);
  });
});
