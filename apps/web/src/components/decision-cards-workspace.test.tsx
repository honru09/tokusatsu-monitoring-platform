import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  DecisionCardsWorkspace,
  type DecisionBoardsPayload,
} from "./decision-cards-workspace";

describe("DecisionCardsWorkspace (K13 UI contract)", () => {
  it("renders separated Japan / Resale / Needs-Facts tabs, money provenance, key questions, and local-only mode without em dashes", () => {
    const initialData: DecisionBoardsPayload = {
      asOf: "2026-12-29T12:00:00Z",
      shadowOnly: true,
      aiMode: "local_only",
      dedupedPhysicalUnitCount: 2,
      droppedDuplicateListingCount: 0,
      expiredExcludedCount: 0,
      japanValueBoard: [
        {
          itemId: "jp-1",
          physicalUnitGroupId: "unit:jp-1",
          board: "japan_value",
          status: "unreviewed",
          isExpired: false,
          isUrgent: false,
          titleRaw: "CSM ファイズギア 送料込み 動作確認済み",
          titleZh: "CSM 555腰带 包邮 已测试",
          sourceName: "Mercari",
          versionSummary: "CSM",
          completenessSummary: "含本体 · 配件齐",
          strongestCounterEvidence: null,
          nextAction: "可认领核实日本相对低价",
          amounts: {
            comparableTotal: {
              amount: 6000,
              currency: "JPY",
              label: "含邮可比价",
              source: "listing_source",
              sourceDetail: "Mercari 标价 + 已核实日邮",
              evidenceTier: "E3",
            },
            japanReferenceP50: {
              amount: 10000,
              currency: "JPY",
              label: "日本 E1 参考中位 (30d)",
              source: "japan_e1_comparable",
              sourceDetail: "同版可比独立样本 n=12 (mercari, yahoo_auctions)",
              evidenceTier: "E1",
              sampleCount: 12,
            },
            chinaReference: null,
          },
          keyQuestions: [],
          claim: null,
          feedbackByUser: {},
        },
      ],
      resaleCandidateBoard: [],
      needsFactsQueue: [],
      expiredCards: [],
    };

    const html = renderToStaticMarkup(
      <DecisionCardsWorkspace
        apiBaseUrl="/backend"
        accountId="wang"
        accountName="王"
        initialData={initialData}
      />,
    );

    expect(html).toContain("日本相对低价榜 (1)");
    expect(html).toContain("转售候选榜 (0)");
    expect(html).toContain("待补事实 (0)");
    expect(html).toContain("无 AI 本地模式");
    expect(html).toContain("来源:");
    expect(html).toContain("n=12");
    expect(html).toContain("认领处理");
    expect(html).toContain("生成询价草稿");
    expect(html).toContain("事实: 误并");
    expect(html).toContain("事实: 已失效");
    expect(html).toContain("事实: 可比不足");
    expect(html).not.toContain("—");
  });

  it("renders a two-sentence empty state when no candidate matches", () => {
    const html = renderToStaticMarkup(
      <DecisionCardsWorkspace
        apiBaseUrl="/backend"
        accountId="wang"
        accountName="王"
        initialData={{
          asOf: "2026-12-30T00:00:00Z",
          shadowOnly: true,
          aiMode: "local_only",
          dedupedPhysicalUnitCount: 0,
          droppedDuplicateListingCount: 0,
          expiredExcludedCount: 0,
          japanValueBoard: [],
          resaleCandidateBoard: [],
          needsFactsQueue: [],
          expiredCards: [],
        }}
      />,
    );
    expect(html).toContain("decision-empty-state");
    expect(html).toContain("刷新榜单");
    expect(html).not.toContain("—");
  });
});
