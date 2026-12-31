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

describe("R26 conc3 clean boost", () => {
  it("boosts batch sizes on strong clean evidence", () => {
    const d = evaluateConcurrencyCapBatchBoost(base);
    expect(d.batchBoostActive).toBe(true);
    expect(d.reason).toBe("conc3_clean_boost");
    expect(d.effectiveBatchSizes.backfill).toBe(18);
    expect(d.effectiveBatchSizes.deep_analysis).toBe(20);
    expect(d.appliedBoosts.descMaxChars).toBeGreaterThanOrEqual(1_200);
    expect(d.appliedBoosts.outputWeightBudget).toBeLessThanOrEqual(13_800);
  });
  it("blocks on weak evidence / cap / env rollback", () => {
    expect(
      evaluateConcurrencyCapBatchBoost({ ...base, requests15m: 20 })
        .blockedReason,
    ).toBe("conc3_insufficient_requests");
    expect(
      evaluateConcurrencyCapBatchBoost({ ...base, splitRate15m: 0.05 })
        .blockedReason,
    ).toBe("conc3_split_rate");
    expect(
      evaluateConcurrencyCapBatchBoost({ ...base, successRate: 0.99 })
        .blockedReason,
    ).toBe("conc3_success_rate");
    expect(
      evaluateConcurrencyCapBatchBoost({ ...base, upstreamP95Ms: 90_000 })
        .blockedReason,
    ).toBe("conc3_p95");
    expect(
      evaluateConcurrencyCapBatchBoost({ ...base, learnedConcurrencyCap: 2 })
        .blockedReason,
    ).toBe("conc3_cap_present");
    expect(
      evaluateConcurrencyCapBatchBoost({
        ...base,
        cfg: fillerConfigFromEnv({ AI_FILLER_CONC3_BOOST_ENABLED: "false" }),
      }).blockedReason,
    ).toBe("concurrency_3_active");
  });
});
