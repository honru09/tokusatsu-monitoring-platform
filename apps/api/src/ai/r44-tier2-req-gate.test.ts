import { describe, expect, it } from "vitest";
import {
  evaluateConcurrencyCapBatchBoost,
  fillerConfigFromEnv,
} from "./ai-filler.service.js";
import { MEGASEEK_GATEWAY_QUEUE_BUDGET_MS } from "./ai-config.js";

// R44 production shape 2027-01-01: budget 36,382 recovering, pacing
// interval ~26s, req15=22, split 0.0455, sr=1, p95 90.9s, zero 429.
// Old conc3 tier2 req gate 40/15m was structurally unreachable under
// pacing (~34/15m max admissible).
const base = {
  cfg: fillerConfigFromEnv({}),
  effectiveBgConcurrency: 3,
  learnedConcurrencyCap: null,
  quotaState: "normal" as const,
  cooldownActive: false,
  splitRate15m: 0.0455,
  requests15m: 22,
  successRate: 1,
  attemptsToday: 500,
  upstreamP95Ms: 56_722,
  latencySamples15m: 22,
};

describe("R44 tier2 req gate pacing-aware", () => {
  it("scales gate under pacing so clean evidence reaches tier2", () => {
    const d = evaluateConcurrencyCapBatchBoost({
      ...base,
      pacingIntervalMs: 26_193,
    });
    // floor(900000/26193*0.65) = 22
    expect(d.safetyObserved.tier2RequestsGate).toBe(22);
    expect(d.safetyObserved.pacingIntervalMs).toBe(26_193);
    expect(d.boostTier).toBe(2);
  });
  it("keeps gate 40 without pacing (rollback shape)", () => {
    const d = evaluateConcurrencyCapBatchBoost(base);
    expect(d.safetyObserved.tier2RequestsGate).toBe(40);
    expect(d.boostTier).toBe(1);
    expect(d.tier2BlockedReason).toBe("conc3_insufficient_requests");
  });
  it("floors gate at 20 and caps at 40", () => {
    expect(
      evaluateConcurrencyCapBatchBoost({ ...base, pacingIntervalMs: 60_000 })
        .safetyObserved.tier2RequestsGate,
    ).toBe(20);
    expect(
      evaluateConcurrencyCapBatchBoost({ ...base, pacingIntervalMs: 5_000 })
        .safetyObserved.tier2RequestsGate,
    ).toBe(40);
  });
  it("still degrades below scaled gate and off below 20", () => {
    const d = evaluateConcurrencyCapBatchBoost({
      ...base,
      requests15m: 21,
      pacingIntervalMs: 26_193,
    });
    expect(d.boostTier).toBe(1);
    expect(
      evaluateConcurrencyCapBatchBoost({
        ...base,
        requests15m: 10,
        pacingIntervalMs: 26_193,
      }).blockedReason,
    ).toBe("conc3_insufficient_requests");
  });
  it("queue budget 210s clears pacing queue under 330s ceiling (R45)", () => {
    expect(MEGASEEK_GATEWAY_QUEUE_BUDGET_MS).toBe(210_000);
  });
});
