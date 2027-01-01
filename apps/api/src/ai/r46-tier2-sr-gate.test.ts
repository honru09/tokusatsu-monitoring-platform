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
  splitRate15m: 0.0238,
  requests15m: 52,
  successRate: 0.9944,
  attemptsToday: 900,
  upstreamP95Ms: 53_968,
  latencySamples15m: 52,
};

describe("R46 conc3 tier2 sr gate", () => {
  it("defaults to 990 permille and reaches tier2 at production sr 0.9944", () => {
    expect(base.cfg.conc3Tier2SrGatePermille).toBe(990);
    const d = evaluateConcurrencyCapBatchBoost(base);
    expect(d.boostTier).toBe(2);
    expect(d.tier2BlockedReason).toBeNull();
  });
  it("env 997 rolls back to the old gate (tier1 degrade)", () => {
    const d = evaluateConcurrencyCapBatchBoost({
      ...base,
      cfg: fillerConfigFromEnv({
        AI_FILLER_CONC3_TIER2_SR_GATE_PERMILLE: "997",
      }),
    });
    expect(d.boostTier).toBe(1);
    expect(d.tier2BlockedReason).toBe("conc3_success_rate");
  });
  it("severe sr line still fully off below 0.99", () => {
    const d = evaluateConcurrencyCapBatchBoost({
      ...base,
      successRate: 0.9894,
    });
    expect(d.batchBoostActive).toBe(false);
    expect(d.blockedReason).toBe("success_rate_below_99pct");
  });
});
