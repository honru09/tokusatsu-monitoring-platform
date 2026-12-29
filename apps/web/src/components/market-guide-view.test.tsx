import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MarketGuideView } from "./market-guide-view";

const sampleGuide = {
  id: "guide-1",
  canonicalSlug: "kamen-rider/faiz/csm-faiz-gear",
  titleZh: "CSM 假面骑士555 驱动器行情指南",
  summaryZh: "基于近 30 日公开已售样本汇总",
  bodyZh: "含邮中位价 ¥32,000，区间 ¥29,500 至 ¥35,000。",
  status: "draft" as const,
  snapshotHash: "abc123456789",
  frozenAt: "2026-12-29T10:00:00.000Z",
  boundMetrics: {
    currentPeriodSampleCount: 28,
    priorPeriodSampleCount: 24,
    medianJpy: 32_000,
    p25Jpy: 29_500,
    p75Jpy: 35_000,
    trendPct: 6.7,
    trendDirection: "up",
  },
};

describe("MarketGuideView (K18 UI contract)", () => {
  it("blocks unauthenticated viewing of drafts and marks authorized drafts noindex", () => {
    const unauthHtml = renderToStaticMarkup(
      <MarketGuideView guide={sampleGuide} isAuthenticated={false} />,
    );
    expect(unauthHtml).toContain("market-guide-unauthorized");
    expect(unauthHtml).toContain("未授权访问已拦截 (401)");
    expect(unauthHtml).not.toContain("含邮中位价 ¥32,000");

    const authDraftHtml = renderToStaticMarkup(
      <MarketGuideView
        guide={sampleGuide}
        isAuthenticated={true}
        onApproveSitePublish={() => {}}
      />,
    );
    expect(authDraftHtml).toContain('data-robots="noindex, nofollow, noarchive"');
    expect(authDraftHtml).toContain("禁止索引");
    expect(authDraftHtml).toContain("人工批准站内发布");
    expect(authDraftHtml).not.toContain("—");

    const pubHtml = renderToStaticMarkup(
      <MarketGuideView
        guide={{ ...sampleGuide, status: "published" }}
        isAuthenticated={true}
        onApproveExternalPush={() => {}}
        onRetract={() => {}}
      />,
    );
    expect(pubHtml).toContain('data-robots="index, follow"');
    expect(pubHtml).toContain("单独批准外部推送");
    expect(pubHtml).toContain("撤稿并清理缓存");
  });
});
