import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  AiResourcesWorkspace,
  mapRuleExperimentsPayload,
  mapTruthReportToPanelProps,
} from "./ai-resources-workspace";
import { readWebMountFlags } from "../lib/mount-flags";

describe("AiResourcesWorkspace (K14/K15/K16 hub + K19 flags)", () => {
  it("maps live truth-report and rule-experiment API payloads into panel props", () => {
    const truthProps = mapTruthReportToPanelProps({
      asOf: "2026-12-30T00:00:00.000Z",
      switches: { shadowMode: true },
      partition: {
        devCount: 20,
        valCount: 10,
        frozenCount: 10,
        physicalClusterLeakCount: 0,
        sameModelOverlapCount: 0,
        frozenIsolationVerified: true,
      },
      fieldConfidenceBounds: [
        {
          field: "version",
          effectiveTrials: 10,
          errors: 0,
          lowerBound: Math.pow(0.05, 1 / 10),
          targetThreshold: 0.98,
          minZeroErrorSampleNeeded: 149,
          status: "insufficient_sample",
        },
      ],
      candidatePool: {
        totalPoolCandidates: 12,
        shownCount: 8,
        rejectedOrBelowCutoffCount: 4,
        highScoreOnlyBiasDetected: false,
        biasWarnings: [],
      },
      humanMinutes: {
        totalHumanMinutes: 15,
        netSavedMinutes: 7,
      },
      batchRealization: {
        days30: {
          realizedContributionJpy: 18500,
          unsoldCapitalTiedUpJpy: 32000,
        },
      },
    });

    expect(truthProps).not.toBeNull();
    expect(truthProps?.shadowOnly).toBe(true);
    expect(truthProps?.fieldBounds).toHaveLength(1);
    expect(truthProps?.batch30d.realizedContributionJpy).toBe(18500);
    expect(mapTruthReportToPanelProps(null)).toBeNull();

    const rulesMapped = mapRuleExperimentsPayload(
      { switches: { shadowMode: true }, rules: [] },
      { sources: [] },
    );
    expect(rulesMapped).toEqual({
      shadowOnly: true,
      rules: [],
      diagnostics: [],
    });
  });

  it("renders K16 dual dashboard, K14 truth panel, and K15 rule review panel across tabs with 2-sentence empty states", () => {
    const dashboardHtml = renderToStaticMarkup(
      <AiResourcesWorkspace
        apiBaseUrl="/backend"
        accountId="wang"
        initialTab="dashboard"
        initialResources={{
          provider: "megaseek",
          model: "deepseek-v4.1-flash",
          todayTokens: 2_500_000,
          dailyTokenLimit: 100_000_000,
          projectedDailyTokens: 8_600_000,
          dashboards: null,
        }}
      />,
    );
    expect(dashboardHtml).toContain("ai-resources-workspace");
    expect(dashboardHtml).toContain("ai-resource-dashboard-empty");
    expect(dashboardHtml).toContain("双看板");
    expect(dashboardHtml).toContain("真值集");
    expect(dashboardHtml).toContain("规则实验");
    expect(dashboardHtml).not.toContain("—");

    const truthHtml = renderToStaticMarkup(
      <AiResourcesWorkspace
        apiBaseUrl="/backend"
        accountId="wang"
        initialTab="truth"
        initialTruthReport={{
          asOf: "2026-12-30T00:00:00.000Z",
          switches: { shadowMode: true },
          partition: {
            devCount: 0,
            valCount: 0,
            frozenCount: 0,
            physicalClusterLeakCount: 0,
            sameModelOverlapCount: 0,
            frozenIsolationVerified: true,
          },
          fieldConfidenceBounds: [],
          candidatePool: {
            totalPoolCandidates: 0,
            shownCount: 0,
            rejectedOrBelowCutoffCount: 0,
            highScoreOnlyBiasDetected: false,
            biasWarnings: [],
          },
          humanMinutes: { totalHumanMinutes: 0, netSavedMinutes: 0 },
          batchRealization: {
            days30: { realizedContributionJpy: 0, unsoldCapitalTiedUpJpy: 0 },
          },
        }}
      />,
    );
    expect(truthHtml).toContain("truth-evaluation-panel");
    expect(truthHtml).toContain("truth-bounds-empty");
    expect(truthHtml).not.toContain("—");

    const rulesHtml = renderToStaticMarkup(
      <AiResourcesWorkspace
        apiBaseUrl="/backend"
        accountId="wang"
        initialTab="rules"
        initialRulesData={{ shadowOnly: true, rules: [], diagnostics: [] }}
      />,
    );
    expect(rulesHtml).toContain("rule-experiments-review-panel");
    expect(rulesHtml).toContain("rule-experiments-empty");
    expect(rulesHtml).toContain("diagnostics-empty");
    expect(rulesHtml).not.toContain("—");
  });

  it("supports K19 mount flags for selective rollback", () => {
    const flags = readWebMountFlags({
      NEXT_PUBLIC_MOUNT_DECISION_CARDS: "false",
      NEXT_PUBLIC_MOUNT_AI_RESOURCES_HUB: "true",
      NEXT_PUBLIC_MOUNT_AI_DASHBOARD: "false",
      NEXT_PUBLIC_MOUNT_TRUTH_EVAL: "false",
      NEXT_PUBLIC_MOUNT_RULE_EXPERIMENTS: "false",
    });
    expect(flags.decisionCards).toBe(false);
    expect(flags.aiResourcesHub).toBe(true);

    const disabledHtml = renderToStaticMarkup(
      <AiResourcesWorkspace apiBaseUrl="/backend" mountFlags={flags} />,
    );
    expect(disabledHtml).toContain("ai-resources-hub-disabled");
  });
});
