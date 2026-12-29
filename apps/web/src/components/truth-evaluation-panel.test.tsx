import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TruthEvaluationPanel } from "./truth-evaluation-panel";

describe("TruthEvaluationPanel (K14 UI contract)", () => {
  it("renders insufficient sample notice, high-score sampling bias alert, frozen isolation, and unsold-batch separation", () => {
    const html = renderToStaticMarkup(
      <TruthEvaluationPanel
        asOf="2026-12-29T12:00:00Z"
        shadowOnly={true}
        partition={{
          devCount: 30,
          valCount: 15,
          frozenCount: 15,
          physicalClusterLeakCount: 0,
          sameModelOverlapCount: 0,
          frozenIsolationVerified: true,
        }}
        fieldBounds={[
          {
            field: "version",
            effectiveTrials: 15,
            errors: 0,
            lowerBound: Math.pow(0.05, 1 / 15),
            targetThreshold: 0.98,
            minZeroErrorSampleNeeded: 149,
            status: "insufficient_sample",
          },
        ]}
        candidatePool={{
          totalPoolCandidates: 2,
          shownCount: 1,
          rejectedOrBelowCutoffCount: 1,
          highScoreOnlyBiasDetected: true,
          biasWarnings: ["只审高分偏差：被过滤候选有 1 件但抽审 0 件"],
        }}
        humanMinutes={{
          totalHumanMinutes: 37,
          netSavedMinutes: 13,
        }}
        batch30d={{
          realizedContributionJpy: 0,
          unsoldCapitalTiedUpJpy: 10000,
        }}
      />,
    );

    expect(html).toContain("样本不足未达标");
    expect(html).toContain("零错需 n&gt;=149");
    expect(html).toContain("只审高分偏差");
    expect(html).toContain("冻结集隔离正常");
    expect(html).toContain("未售批次不计收入");
    expect(html).not.toContain("—");
  });
});
