import { afterEach, describe, expect, it, vi } from "vitest";
import { AiController } from "./ai.controller.js";
import { AiFillerService } from "./ai-filler.service.js";
import {
  evaluateMegaseekSprintAllowance,
  forecastMegaseekCapacity,
  megaseekSprintPolicy,
} from "./megaseek.policy.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function createPrismaMock() {
  return {
    item: {
      count: vi.fn().mockResolvedValue(0),
      findMany: vi.fn().mockResolvedValue([]),
      update: vi.fn().mockResolvedValue({}),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    itemClassification: { create: vi.fn().mockResolvedValue({ id: "c1" }) },
    reviewQueue: { upsert: vi.fn().mockResolvedValue({ id: "r1" }) },
    aiBrief: { count: vi.fn().mockResolvedValue(0) },
    aiRun: { groupBy: vi.fn().mockResolvedValue([]) },
  };
}

describe("K16 API integration: conditional sprint gates, filler enforcement, resources & Prometheus metrics", () => {
  it("defaults sprint policy to disabled & shadow mode (K19 safe rollout)", () => {
    const policy = megaseekSprintPolicy({});
    expect(policy.sprintDisabled).toBe(true);
    expect(policy.sprintShadow).toBe(true);
    expect(policy.degradeRatio).toBe(0.8);
    expect(policy.stopRatio).toBe(0.95);
    expect(policy.utcCutoffStopLongBatchSeconds).toBe(600);
  });

  it("blocks filler cycle on human backlog, core latency degradation, reconciliation drift, UTC cutoff, and 80% outside late window", async () => {
    vi.stubEnv("AI_SPRINT_DISABLED", "false");
    vi.stubEnv("AI_SPRINT_SHADOW", "false");
    const prisma = createPrismaMock();
    const productAi = { execute: vi.fn() };

    const makeGateway = (quotaState: "normal" | "degraded" | "stopped" = "normal") => ({
      resourceStatus: vi.fn().mockResolvedValue({
        configured: true,
        available: true,
        quotaState,
        resetAt: "2026-12-30T00:00:00.000Z",
        ledger: {
          effectiveLimit: 100_000_000,
          conservativeCommittedTokens:
            quotaState === "degraded" ? 82_000_000 : 40_000_000,
          safeAvailableTokens:
            quotaState === "degraded" ? 12_000_000 : 55_000_000,
          reconciliationDriftRatio: 0,
        },
      }),
      executeJson: vi.fn(),
    });

    const fillerNormal = new AiFillerService(
      prisma as never,
      makeGateway("normal") as never,
      productAi as never,
    );

    // 1. Human review backlog blocks expansion
    const resBacklog = await fillerNormal.runFillerCycle({
      now: new Date("2026-12-29T12:00:00.000Z"),
      pendingHumanReviews: 95,
    });
    expect(resBacklog.stopped).toBe(true);
    expect(resBacklog.skipped).toBe("k16_gate_human_review_backlog");

    // 2. Core latency degraded >20% for >=10m blocks expansion
    const resLatency = await fillerNormal.runFillerCycle({
      now: new Date("2026-12-29T12:00:00.000Z"),
      coreApiP95Ms: 700,
      coreApiBaselineP95Ms: 400,
      coreLatencyDegradedMinutes: 12,
    });
    expect(resLatency.stopped).toBe(true);
    expect(resLatency.skipped).toBe("k16_gate_core_latency_degraded");

    // 3. Reconciliation drift > 1% blocks expansion
    const resDrift = await fillerNormal.runFillerCycle({
      now: new Date("2026-12-29T12:00:00.000Z"),
      reconciliationDriftRatio: 0.025,
    });
    expect(resDrift.stopped).toBe(true);
    expect(resDrift.skipped).toBe("k16_gate_reconciliation_drift_exceeded");

    // 4. UTC countdown cutoff (23:55 UTC = 08:55 JST) blocks long batches
    const resCutoff = await fillerNormal.runFillerCycle({
      now: new Date("2026-12-29T23:55:00.000Z"),
    });
    expect(resCutoff.stopped).toBe(true);
    expect(resCutoff.skipped).toBe("k16_gate_utc_midnight_cutoff");

    // 5. 80%-95% degraded outside last 4h window blocks sprint even when AI_SPRINT_DISABLED=false
    const fillerDegraded = new AiFillerService(
      prisma as never,
      makeGateway("degraded") as never,
      productAi as never,
    );
    const resEarly80 = await fillerDegraded.runFillerCycle({
      now: new Date("2026-12-29T15:00:00.000Z"),
    });
    expect(resEarly80.stopped).toBe(true);
    expect(resEarly80.skipped).toBe("k16_gate_quota_80_outside_late_window");

    // 6. Burst 429 blocks sprint
    const res429 = await fillerNormal.runFillerCycle({
      now: new Date("2026-12-29T12:00:00.000Z"),
      rate429CountLast15m: 2,
    });
    expect(res429.stopped).toBe(true);
    expect(res429.skipped).toBe("k16_gate_burst_429_rate_limit");

    // Zero real upstream calls executed
    expect(productAi.execute).not.toHaveBeenCalled();
  });

  it("exposes enriched GET /ai/resources, GET /ai/dashboards, and Prometheus GET /ai/metrics", async () => {
    const forecast = forecastMegaseekCapacity({
      now: new Date("2026-12-29T12:00:00.000Z"),
      effectiveDailyLimit: 100_000_000,
      committedTokens: 10_000_000,
      safeAvailableTokens: 85_000_000,
      availableSlots: 2,
      effectiveRpm: 7,
      inventory: [
        {
          category: "title",
          eligibleItems: 3000,
          avgBatchSize: 30,
          avgTokensPerRequest: 4500,
          avgServiceSeconds: 10,
        },
      ],
    });
    const gate = evaluateMegaseekSprintAllowance({
      now: new Date("2026-12-29T12:00:00.000Z"),
      effectiveDailyLimit: 100_000_000,
      committedTokens: 10_000_000,
      safeAvailableTokens: 85_000_000,
      reconciliationDriftRatio: 0,
      egressDisabled: false,
      backgroundDisabled: false,
      pendingHumanReviews: 0,
      eligibleRequestCount: 100,
    });

    const gateway = {
      resourceStatus: vi.fn().mockResolvedValue({
        provider: "megaseek",
        model: "deepseek-v4.1-flash",
        todayTokens: 10_000_000,
        dailyTokenLimit: 100_000_000,
        sprintForecast: forecast,
        sprintGate: gate,
        dashboards: { recomputableVersion: "k16-dual-v1" },
      }),
      sprintAndDashboardSnapshot: vi.fn().mockResolvedValue({
        provider: "megaseek",
        model: "deepseek-v4.1-flash",
        sprintForecast: forecast,
        sprintGate: gate,
        dashboards: { recomputableVersion: "k16-dual-v1" },
      }),
      prometheusMetricsText: vi
        .fn()
        .mockResolvedValue(
          '# TYPE tokusatsu_ai_daily_tokens_used gauge\ntokusatsu_ai_daily_tokens_used{provider="megaseek",model="deepseek-v4.1-flash"} 10000000\n',
        ),
    };
    const filler = {
      fillerStatus: vi.fn().mockResolvedValue({
        enabled: true,
        queues: {
          backfill: { remaining: 3000, processed: 100, total: 3100 },
          deep_analysis: { remaining: 1000, processed: 50, total: 1050 },
          duplicate_detection: { remaining: 500, processed: 0, total: 500 },
          market_content: { remaining: 4, processed: 0, total: 4 },
        },
      }),
    };
    const controller = new AiController(
      {} as never,
      gateway as never,
      {} as never,
      filler as never,
    );

    const resources = await controller.resources();
    expect(resources).toMatchObject({
      provider: "megaseek",
      sprintForecast: expect.objectContaining({ eligibleRequestCount: 100 }),
      sprintGate: expect.objectContaining({ sprintAllowed: false }),
      dashboards: expect.objectContaining({ recomputableVersion: "k16-dual-v1" }),
    });
    expect(gateway.sprintAndDashboardSnapshot).toHaveBeenCalledTimes(1);

    const dashboards = await controller.dashboards();
    expect(dashboards).toMatchObject({
      provider: "megaseek",
      dashboards: expect.objectContaining({ recomputableVersion: "k16-dual-v1" }),
    });

    const prom = await controller.prometheusMetrics();
    expect(prom).toContain("tokusatsu_ai_daily_tokens_used");
  });
});
