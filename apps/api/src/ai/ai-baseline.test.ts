import { afterEach, describe, expect, it, vi } from "vitest";
import {
  OUTBOUND_AI_ENTRYPOINTS,
  buildRuntimeBaselineSummary,
  buildUsageFunnel24h,
  classifyPrimaryIdleReason,
} from "./ai-baseline.js";

const origEnv = { ...process.env };

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in origEnv)) delete process.env[key];
  }
  Object.assign(process.env, origEnv);
});

describe("K01 Deployment & Usage Baseline", () => {
  it("produces a secret-free runtime summary with SHA, limits, entrypoints and conflict warnings", () => {
    process.env.MEGASEEK_API_KEY = "ms-super-secret-value-999999999999";
    process.env.ZHIPU_API_KEY = "0123456789abcdef0123456789abcdef.secretPart12345678";
    process.env.MEGASEEK_PRIVATE_DATA_AUTHORIZED = "true";
    process.env.GIT_SHA = "c98879d";

    const summary = buildRuntimeBaselineSummary(process.env, new Date("2026-12-29T12:00:00Z"));
    const serialized = JSON.stringify(summary);

    expect(summary.runtimeSha).toBe("c98879d");
    expect(summary.limits.gatewayTotalRpmLimit).toBe(9);
    expect(summary.limits.gatewayBackgroundRpmLimit).toBe(7);
    expect(summary.limits.globalMaxConcurrency).toBe(3);
    expect(summary.limits.backgroundMaxConcurrency).toBe(2);
    expect(summary.limits.backgroundCooldownMs).toBe(600_000);
    expect(summary.outboundEntrypoints.length).toBe(OUTBOUND_AI_ENTRYPOINTS.length);
    expect(summary.configConflicts.some((c) => c.includes("MEGASEEK_PRIVATE_DATA_AUTHORIZED"))).toBe(true);
    // Secret zero-leak guarantee
    expect(serialized).not.toContain("ms-super-secret-value");
    expect(serialized).not.toContain("secretPart12345678");
  });

  it("classifies mutually-exclusive primary idle reasons across all K01 failure/idle scenarios", () => {
    const base = {
      egressDisabled: false,
      backgroundDisabled: false,
      providerConfigured: true,
      dailyUsedTokens: 0,
      dailyTokenLimit: 100_000_000,
      providerInCooldown: false,
      eligibleBacklogCount: 100,
      attempted24h: 0,
      succeeded24h: 0,
      cached24h: 0,
      visionDeferred24h: 0,
      dataPolicyBlocked24h: 0,
      rateOrConcurrencyErrors24h: 0,
    };

    expect(classifyPrimaryIdleReason({ ...base, egressDisabled: true })).toBe("egress_kill_switch");
    expect(classifyPrimaryIdleReason({ ...base, providerConfigured: false })).toBe("provider_unconfigured");
    expect(classifyPrimaryIdleReason({ ...base, dailyUsedTokens: 100_000_000 })).toBe("quota_exhausted");
    expect(classifyPrimaryIdleReason({ ...base, providerInCooldown: true })).toBe("provider_cooldown");
    expect(classifyPrimaryIdleReason({ ...base, dataPolicyBlocked24h: 5 })).toBe("data_policy_blocked");
    expect(classifyPrimaryIdleReason({ ...base, visionDeferred24h: 12 })).toBe("vision_deferred_only");
    expect(classifyPrimaryIdleReason({ ...base, backgroundDisabled: true })).toBe("background_disabled");
    expect(classifyPrimaryIdleReason({ ...base, eligibleBacklogCount: 0 })).toBe("empty_supply");
    expect(classifyPrimaryIdleReason({ ...base, eligibleBacklogCount: 0, cached24h: 50, attempted24h: 50 })).toBe("cache_saturated");
    expect(classifyPrimaryIdleReason({ ...base, attempted24h: 100, cached24h: 95, succeeded24h: 0 })).toBe("cache_saturated");
    expect(classifyPrimaryIdleReason({ ...base, succeeded24h: 10, rateOrConcurrencyErrors24h: 3 })).toBe("rate_or_concurrency_limited");
    expect(classifyPrimaryIdleReason({ ...base, succeeded24h: 200 })).toBe("active_utilization");
  });

  it("builds a 24h traffic funnel from Prisma aggregates", async () => {
    const mockPrisma = {
      aiRun: {
        groupBy: vi
          .fn()
          .mockResolvedValueOnce([
            { status: "succeeded", _count: { _all: 40 }, _sum: { inputTokens: 200_000, outputTokens: 100_000, quotaReservation: 300_000 } },
            { status: "cached", _count: { _all: 60 }, _sum: { inputTokens: 0, outputTokens: 0, quotaReservation: 0 } },
            { status: "failed", _count: { _all: 2 }, _sum: { inputTokens: 0, outputTokens: 0, quotaReservation: 5_000 } },
          ])
          .mockResolvedValueOnce([
            { task: "translation", _count: { _all: 40 }, _sum: { quotaReservation: 300_000, inputTokens: 200_000, outputTokens: 100_000 } },
          ])
          .mockResolvedValueOnce([
            { errorCode: "AI_VISION_DEFERRED", _count: { _all: 2 } },
          ]),
      },
      aiProviderState: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      item: {
        count: vi.fn().mockResolvedValue(1200),
      },
    };

    const funnel = await buildUsageFunnel24h(mockPrisma, {
      now: new Date("2026-12-29T12:00:00Z"),
      providerConfigured: true,
      dailyUsedTokens: 300_000,
      dailyTokenLimit: 100_000_000,
    });

    expect(funnel.eligibleBacklogCount).toBe(1200);
    expect(funnel.attempted).toBe(102);
    expect(funnel.succeeded).toBe(40);
    expect(funnel.cached).toBe(60);
    expect(funnel.totalTokensSettled).toBe(300_000);
    expect(funnel.byErrorCode.AI_VISION_DEFERRED).toBe(2);
    expect(funnel.primaryIdleReason).toBe("active_utilization");
  });
});
