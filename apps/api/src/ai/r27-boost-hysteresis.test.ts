import { describe, expect, it } from "vitest";
import {
  evaluateConcurrencyCapBatchBoost,
  fillerConfigFromEnv,
} from "./ai-filler.service.js";

const base = {
  cfg: fillerConfigFromEnv({}),
  effectiveBgConcurrency: 3,
  learnedConcurrencyCap: null,
  quotaState: "normal" as const,
  cooldownActive: false,
  splitRate15m: 0,
  requests15m: 58,
  successRate: 0.9975,
  attemptsToday: 500,
  upstreamP95Ms: 56_722,
  latencySamples15m: 58,
};

describe("R27 conc3 boost hysteresis", () => {
  it("degrades to tier1 on mild split breach instead of full off", () => {
    const d = evaluateConcurrencyCapBatchBoost({
      ...base,
      splitRate15m: 0.0638,
      requests15m: 47,
    });
    expect(d.batchBoostActive).toBe(true);
    expect(d.boostTier).toBe(1);
    expect(d.reason).toBe("conc3_degraded_tier1");
    expect(d.tier2BlockedReason).toBe("conc3_split_rate");
    expect(d.effectiveBatchSizes.backfill).toBeGreaterThan(14);
  });
  it("degrades on mild sr/p95/requests breaches", () => {
    for (const patch of [
      // R46: sr gate 997->990 permille, sr 0.995 now reaches tier2
      { upstreamP95Ms: 95_000 }, // R33 gate 90s
      { requests15m: 30 },
    ]) {
      const d = evaluateConcurrencyCapBatchBoost({ ...base, ...patch });
      expect(d.batchBoostActive).toBe(true);
      expect(d.boostTier).toBe(1);
    }
  });
  it("still fully off on severe lines", () => {
    expect(
      evaluateConcurrencyCapBatchBoost({ ...base, splitRate15m: 0.12 })
        .batchBoostActive,
    ).toBe(false);
    expect(
      evaluateConcurrencyCapBatchBoost({ ...base, successRate: 0.98 })
        .batchBoostActive,
    ).toBe(false);
    expect(
      evaluateConcurrencyCapBatchBoost({ ...base, cooldownActive: true })
        .batchBoostActive,
    ).toBe(false);
    expect(
      evaluateConcurrencyCapBatchBoost({ ...base, requests15m: 10 })
        .blockedReason,
    ).toBe("conc3_insufficient_requests");
  });
  it("clean evidence stays tier2", () => {
    const d = evaluateConcurrencyCapBatchBoost(base);
    expect(d.boostTier).toBe(2);
    expect(d.reason).toBe("conc3_clean_boost");
  });
});
