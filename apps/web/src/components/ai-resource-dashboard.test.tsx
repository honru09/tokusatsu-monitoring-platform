import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AiResourceDashboard } from "./ai-resource-dashboard";

describe("AiResourceDashboard (K16 UI contract)", () => {
  it("renders loading, error, empty, and full dual-board states without em dashes", () => {
    const loadingHtml = renderToStaticMarkup(
      <AiResourceDashboard data={null} loading={true} />,
    );
    expect(loadingHtml).toContain("ai-resource-dashboard-loading");

    const errorHtml = renderToStaticMarkup(
      <AiResourceDashboard data={null} error="API 超时" onRefresh={() => {}} />,
    );
    expect(errorHtml).toContain("ai-resource-dashboard-error");
    expect(errorHtml).toContain("API 超时");

    const emptyHtml = renderToStaticMarkup(<AiResourceDashboard data={null} />);
    expect(emptyHtml).toContain("ai-resource-dashboard-empty");

    const fullHtml = renderToStaticMarkup(
      <AiResourceDashboard
        data={{
          provider: "megaseek",
          model: "deepseek-v4.1-flash",
          resetAt: "2026-12-30T00:00:00.000Z",
          sprintForecast: {
            remainingUtcMinutes: 180,
            availableSlots: 2,
            effectiveRpm: 7,
            usableSlotSecondsRemaining: 17280,
            eligibleRequestCount: 400,
            reachableTokens: 3_600_000,
            projectedEndOfDayTokens: 23_600_000,
            limitingFactor: "inventory_exhausted",
            unusedReason: "insufficient_eligible_inventory",
          },
          sprintGate: {
            usageRatio: 0.82,
            quotaBand: "between_80_95",
            sprintAllowed: false,
            urgentRealtimeAllowed: true,
            blockers: ["sprint_disabled"],
            reasons: ["AI_SPRINT_DISABLED=true，条件冲刺默认关闭"],
          },
          dashboards: {
            utilizationAndStability: {
              utilizationPct: 20,
              verifiedDailyTokens: 20_000_000,
              effectiveDailyLimit: 100_000_000,
              rollingRpmPeak: 8,
              utilizationGapTokens: 3_600_000,
              stability: {
                rate429Count: 0,
                quota429Count: 0,
                unreconciledTokens: 120_000,
                coreRefreshP95Ms: 380,
                zeroToleranceViolations: { allClean: true },
              },
            },
            businessValue: {
              data: {
                verifiedAssetsPerMillionTokens: 80,
                qualifiedPassRate: 0.89,
              },
              humanEfficiency: {
                qualifiedCandidatesPerHour: 6.5,
                netSavedMinutes: 65,
              },
              ranking: {
                top20HitRate: 0.7,
                top20ApprovedCount: 14,
              },
              operationsAndSelfImprovement: {
                realizedContribution30dJpy: 48_500,
                ruleNetSavedMinutes: 35,
              },
            },
          },
        }}
      />,
    );

    expect(fullHtml).toContain("看板一: 烧得满与烧得稳");
    expect(fullHtml).toContain("看板二: 烧得值");
    expect(fullHtml).toContain("已拦截放量");
    expect(fullHtml).toContain("AI_SPRINT_DISABLED=true");
    expect(fullHtml).toContain("17,280s");
    expect(fullHtml).not.toContain("—");
  });
});
