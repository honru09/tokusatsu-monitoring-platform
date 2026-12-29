import { describe, expect, it, vi } from "vitest";
import { MonitoringService } from "./monitoring.service.js";

describe("K15 MonitoringService local diagnostics, per-source pause, and rule experiments", () => {
  function makeFixture() {
    const sources = new Map<string, any>([
      [
        "mercari",
        {
          id: "src-m",
          key: "mercari",
          displayName: "Mercari",
          enabled: true,
          circuitOpenAt: null,
          failureCount: 0,
        },
      ],
      [
        "rakuma",
        {
          id: "src-r",
          key: "rakuma",
          displayName: "ラクマ",
          enabled: true,
          circuitOpenAt: null,
          failureCount: 5,
        },
      ],
    ]);

    const now = new Date("2026-12-29T12:00:00Z");
    const crawlJobs = [
      // Mercari: HTTP 200 ok, high parse failure & field missing -> page_structure_change
      ...Array.from({ length: 10 }, (_, idx) => ({
        id: `jm-${idx}`,
        sourceId: "src-m",
        status: "succeeded",
        errorText: null,
        metrics: {
          candidates: 10,
          detailFailed: 4,
          fieldMissingRate: 0.32,
          baselineFieldMissingRate: 0.02,
        },
        createdAt: now,
      })),
      // Rakuma: 8/10 failed with 503 timeout -> single_channel_outage
      ...Array.from({ length: 10 }, (_, idx) => ({
        id: `jr-${idx}`,
        sourceId: "src-r",
        status: idx < 8 ? "failed" : "succeeded",
        errorText: idx < 8 ? "HTTP 503 timeout" : null,
        metrics: { candidates: idx < 8 ? 0 : 5 },
        createdAt: now,
      })),
    ];

    const prisma = {
      source: {
        findMany: vi.fn(async () => [...sources.values()]),
        findUnique: vi.fn(async ({ where }: any) => sources.get(where.key) ?? null),
        update: vi.fn(async ({ where, data }: any) => {
          const next = { ...sources.get(where.key), ...data };
          sources.set(where.key, next);
          return next;
        }),
      },
      crawlJob: {
        findMany: vi.fn(async () => crawlJobs),
      },
    };
    return { service: new MonitoringService(prisma as never), sources, prisma };
  }

  it("diagnoses page structure change vs single-channel outage locally and pauses only the affected source", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const { service, sources } = makeFixture();

    const diag = await service.localCrawlerDiagnostics();
    expect(diag.megaseekCalls).toBe(0);
    expect(diag.localOnly).toBe(true);
    expect(diag.autoMergeMainAllowed).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();

    const byKey = new Map(diag.sources.map((s) => [s.sourceKey, s]));
    expect(byKey.get("mercari")?.cause).toBe("page_structure_change");
    expect(byKey.get("rakuma")?.cause).toBe("single_channel_outage");

    // Pause only rakuma -> mercari stays enabled
    await service.setSourcePaused("rakuma", true, "wang", "503 单渠道故障");
    expect(sources.get("rakuma").enabled).toBe(false);
    expect(sources.get("mercari").enabled).toBe(true);
  });

  it("runs local rule proposal, blocks unapproved rules from live, approves canary, and auto-rolls back on regression", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const { service } = makeFixture();

    const proposed = service.proposeAndEvaluateRules({
      errorCases: [
        {
          sampleId: "e1",
          physicalUnitGroupId: "u1",
          sourceKey: "mercari",
          text: "CSM ファイズギア 箱のみで本体なし",
          errorCode: "parts_as_complete",
          targetField: "mainBody",
          expectedValue: "packaging_or_parts_only",
          humanReviewNote: "内部标签，严禁外发",
        },
        {
          sampleId: "e2",
          physicalUnitGroupId: "u2",
          sourceKey: "mercari",
          text: "DX ベルト 箱のみ",
          errorCode: "parts_as_complete",
          targetField: "mainBody",
          expectedValue: "packaging_or_parts_only",
        },
      ],
      evalSamples: [
        {
          sampleId: "v1",
          physicalUnitGroupId: "uv1",
          sourceKey: "mercari",
          text: "CSM ファイズギア 箱のみで本体なし",
          groundTruthMatch: true,
          baselinePredictedMatch: false,
          split: "val",
        },
        {
          sampleId: "v2",
          physicalUnitGroupId: "uv2",
          sourceKey: "mercari",
          text: "CSM ファイズギア 箱のみ傷あり 本体完品",
          groundTruthMatch: false,
          baselinePredictedMatch: false,
          isCounterExample: true,
          split: "val",
        },
      ],
    });

    expect(proposed.megaseekCalls).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(proposed.rules).toHaveLength(1);
    const rule = proposed.rules[0]!;
    expect(rule.status).toBe("awaiting_human_approval");

    // Before human approval -> ZERO live effect
    const preLive = service.evaluateRulesForItem(
      { itemId: "item-1", sourceKey: "mercari", text: "CSM 箱のみで本体なし" },
      false,
    );
    expect(preLive.liveMatches).toHaveLength(0);

    // Human approves -> 5% canary
    const approved = service.approveRuleExperiment(rule.ruleId, "wang");
    expect(approved.status).toBe("approved");
    expect(approved.canaryPercent).toBe(5);

    // Regression detected during canary -> auto rollback!
    const checked = service.checkRuleCanary(rule.ruleId, {
      sampleCount: 30,
      falsePositiveRate: 0.08,
      counterExampleHits: 1,
      unknownRateSpike: 0,
    });
    expect(checked.action).toBe("rolled_back");
    expect(checked.rule.status).toBe("rolled_back");
    expect(checked.rule.canaryPercent).toBe(0);
    expect(checked.rule.revocationHistory).toHaveLength(1);
  });
});
