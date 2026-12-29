import { describe, expect, it, vi } from "vitest";
import {
  diagnoseCrawlerSourcesLocally,
  setCrawlerSourcePaused,
} from "./local-diagnostics.service.js";

describe("K15 local-diagnostics.service", () => {
  it("distinguishes page structure change, single-channel outage, access restriction, and demand shift with ZERO MegaSeek calls", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const report = diagnoseCrawlerSourcesLocally([
      {
        sourceKey: "mercari",
        displayName: "Mercari",
        enabled: true,
        totalJobs: 20,
        failedJobs: 1,
        http200Count: 19,
        http403Or429Count: 0,
        http5xxOrTimeoutCount: 1,
        parseFailureCount: 8,
        fieldMissingRate: 0.35,
        baselineFieldMissingRate: 0.02,
        candidatesFetched: 120,
        baselineCandidatesFetched: 150,
      },
      {
        sourceKey: "rakuma",
        displayName: "ラクマ",
        enabled: true,
        totalJobs: 20,
        failedJobs: 14,
        http200Count: 6,
        http403Or429Count: 0,
        http5xxOrTimeoutCount: 14,
        parseFailureCount: 0,
        fieldMissingRate: 0.02,
        baselineFieldMissingRate: 0.02,
        candidatesFetched: 20,
        baselineCandidatesFetched: 100,
      },
      {
        sourceKey: "surugaya",
        displayName: "駿河屋",
        enabled: true,
        totalJobs: 20,
        failedJobs: 10,
        http200Count: 10,
        http403Or429Count: 10,
        http5xxOrTimeoutCount: 0,
        parseFailureCount: 0,
        fieldMissingRate: 0.01,
        baselineFieldMissingRate: 0.01,
        candidatesFetched: 40,
        baselineCandidatesFetched: 100,
      },
      {
        sourceKey: "yahoo_auctions",
        displayName: "Yahoo!オークション",
        enabled: true,
        totalJobs: 20,
        failedJobs: 0,
        http200Count: 20,
        http403Or429Count: 0,
        http5xxOrTimeoutCount: 0,
        parseFailureCount: 0,
        fieldMissingRate: 0.01,
        baselineFieldMissingRate: 0.01,
        candidatesFetched: 40,
        baselineCandidatesFetched: 100,
      },
      {
        sourceKey: "yahoo_fleamarket",
        displayName: "Yahoo!フリマ",
        enabled: true,
        totalJobs: 20,
        failedJobs: 0,
        http200Count: 20,
        http403Or429Count: 0,
        http5xxOrTimeoutCount: 0,
        parseFailureCount: 0,
        fieldMissingRate: 0.01,
        baselineFieldMissingRate: 0.01,
        candidatesFetched: 110,
        baselineCandidatesFetched: 100,
      },
    ]);

    expect(report.megaseekCalls).toBe(0);
    expect(report.localOnly).toBe(true);
    expect(report.autoMergeMainAllowed).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();

    const byKey = new Map(report.sources.map((s) => [s.sourceKey, s]));
    expect(byKey.get("mercari")?.cause).toBe("page_structure_change");
    expect(byKey.get("mercari")?.shouldAutoPauseRecommendation).toBe(true);
    expect(byKey.get("rakuma")?.cause).toBe("single_channel_outage");
    expect(byKey.get("surugaya")?.cause).toBe("access_restricted");
    expect(byKey.get("surugaya")?.recommendedAction).toBe(
      "backoff_and_pause_no_bypass",
    );
    expect(byKey.get("yahoo_auctions")?.cause).toBe("demand_or_supply_shift");
    expect(byKey.get("yahoo_auctions")?.shouldAutoPauseRecommendation).toBe(
      false,
    );
    expect(byKey.get("yahoo_fleamarket")?.cause).toBe("healthy");
  });

  it("pauses and resumes an individual source without touching other sources", async () => {
    const db = new Map<string, any>([
      ["rakuma", { key: "rakuma", enabled: true, circuitOpenAt: null }],
      ["mercari", { key: "mercari", enabled: true, circuitOpenAt: null }],
    ]);
    const prismaMock = {
      source: {
        findUnique: vi.fn(async ({ where }: any) => db.get(where.key) ?? null),
        update: vi.fn(async ({ where, data }: any) => {
          const next = { ...db.get(where.key), ...data };
          db.set(where.key, next);
          return next;
        }),
      },
    };

    const paused = await setCrawlerSourcePaused({
      prismaClient: prismaMock,
      sourceKey: "rakuma",
      paused: true,
      actor: "wang",
      reason: "单渠道 5xx 故障暂停",
    });
    expect(paused.enabled).toBe(false);
    expect(db.get("rakuma").enabled).toBe(false);
    expect(db.get("mercari").enabled).toBe(true);

    const resumed = await setCrawlerSourcePaused({
      prismaClient: prismaMock,
      sourceKey: "rakuma",
      paused: false,
      actor: "wang",
      reason: "故障恢复",
    });
    expect(resumed.enabled).toBe(true);
    expect(db.get("rakuma").circuitOpenAt).toBeNull();
  });
});
