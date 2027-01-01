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
    // R27 hysteresis: mild breaches degrade to tier1, not full off.
    for (const patch of [
      { requests15m: 20 },
      { splitRate15m: 0.07 },
      // R46: sr gate 997->990 permille; sr 0.99 now reaches tier2
      { upstreamP95Ms: 95_000 }, // R33 gate 90s
    ]) {
      const d = evaluateConcurrencyCapBatchBoost({ ...base, ...patch });
      expect(d.batchBoostActive).toBe(true);
      expect(d.boostTier).toBe(1);
    }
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
