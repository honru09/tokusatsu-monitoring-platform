import { describe, expect, it } from "vitest";
import {
  computeWindowSuccessRate,
  evaluateConcurrencyCapBatchBoost,
  fillerConfigFromEnv,
} from "./ai-filler.service.js";

const MIN = 60_000;

describe("R32 rolling success-rate window", () => {
  it("computes 15m window rate from cumulative snapshots", () => {
    const now = 100 * MIN;
    const r = computeWindowSuccessRate(
      [
        { atMs: now - 20 * MIN, processed: 1000, failed: 50 },
        { atMs: now - 15 * MIN, processed: 1100, failed: 55 },
        { atMs: now, processed: 1600, failed: 55 },
      ],
      now,
    );
    expect(r?.attempts).toBe(500);
    expect(r?.successRate).toBe(1);
  });

  it("returns null on short span or small sample (fallback to today)", () => {
    const now = 100 * MIN;
    expect(
      computeWindowSuccessRate(
        [
          { atMs: now - 5 * MIN, processed: 0, failed: 0 },
          { atMs: now, processed: 500, failed: 0 },
        ],
        now,
      ),
    ).toBeNull();
    expect(
      computeWindowSuccessRate(
        [
          { atMs: now - 15 * MIN, processed: 0, failed: 0 },
          { atMs: now, processed: 50, failed: 0 },
        ],
        now,
      ),
    ).toBeNull();
    expect(computeWindowSuccessRate([], now)).toBeNull();
  });

  it("window sr near 1 unblocks tier2 despite low today sr", () => {
    const d = evaluateConcurrencyCapBatchBoost({
      cfg: fillerConfigFromEnv({}),
      effectiveBgConcurrency: 2,
      learnedConcurrencyCap: 2,
      quotaState: "normal",
      cooldownActive: false,
      splitRate15m: 0,
      requests15m: 31,
      successRate: 1,
      successRateSource: "window15m",
      attemptsToday: 5000,
      upstreamP95Ms: 70_000,
      latencySamples15m: 31,
    });
    expect(d.boostTier).toBe(2);
    expect(d.safetyObserved.successRateSource).toBe("window15m");
  });

  it("low window sr still blocks tier2 and severe line still full-off", () => {
    const base = {
      cfg: fillerConfigFromEnv({}),
      effectiveBgConcurrency: 2,
      learnedConcurrencyCap: 2,
      quotaState: "normal" as const,
      cooldownActive: false,
      splitRate15m: 0,
      requests15m: 31,
      successRateSource: "window15m" as const,
      attemptsToday: 5000,
      upstreamP95Ms: 70_000,
      latencySamples15m: 31,
    };
    const mild = evaluateConcurrencyCapBatchBoost({
      ...base,
      successRate: 0.995,
    });
    expect(mild.boostTier).toBe(1);
    expect(mild.tier2BlockedReason).toBe("tier2_success_rate");
    const severe = evaluateConcurrencyCapBatchBoost({
      ...base,
      successRate: 0.98,
    });
    expect(severe.batchBoostActive).toBe(false);
  });

  it("env rollback flag parses", () => {
    expect(
      fillerConfigFromEnv({ AI_FILLER_BOOST_SR_WINDOW_ENABLED: "false" })
        .boostSrWindowEnabled,
    ).toBe(false);
    expect(fillerConfigFromEnv({}).boostSrWindowEnabled).toBe(true);
  });
});
