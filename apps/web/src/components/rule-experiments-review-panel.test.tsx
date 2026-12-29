import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RuleExperimentsReviewPanel } from "./rule-experiments-review-panel";

describe("RuleExperimentsReviewPanel (K15 UI contract)", () => {
  it("renders candidate rules, counter-examples, offline diffs, human approval gate, and per-source diagnostics without em dashes", () => {
    const html = renderToStaticMarkup(
      <RuleExperimentsReviewPanel
        shadowOnly={true}
        rules={[
          {
            ruleId: "rule_box_only",
            version: 1,
            name: "箱のみ -> mainBody:packaging_or_parts_only",
            applicableSources: ["mercari"],
            operators: [{ op: "exact_term" }, { op: "exclude_term" }],
            positiveExamples: [{ text: "CSM ファイズギア 箱のみで本体なし" }],
            counterExamples: [{ text: "CSM ファイズギア 箱のみ傷あり 本体美品" }],
            status: "awaiting_human_approval",
            canaryPercent: 0,
            offlineDiff: {
              splitUsed: "val",
              affectedHistoricalCount: 1,
              counterExampleFalsePositives: 0,
              passed: true,
              eliminationReasons: [],
            },
            revocationHistory: [],
          },
        ]}
        diagnostics={[
          {
            sourceKey: "mercari",
            displayName: "Mercari",
            enabled: true,
            cause: "page_structure_change",
            summary: "解析失败率骤增，建议暂停并离线回放",
            shouldAutoPauseRecommendation: true,
          },
        ]}
        onApproveRule={() => {}}
        onToggleSourcePause={() => {}}
      />,
    );

    expect(html).toContain("不经 MegaSeek");
    expect(html).toContain("不自动合并 main");
    expect(html).toContain("箱のみ傷あり");
    expect(html).toContain("人工批准 (从 5% 灰度开始)");
    expect(html).toContain("页面结构变化");
    expect(html).toContain("暂停此来源");
    expect(html).not.toContain("—");
  });
});
