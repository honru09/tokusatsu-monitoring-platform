import { describe, expect, it } from "vitest";
import { GlobalAiAdmissionController } from "./ai-global-admission.js";
import {
  evaluateConcurrencyCapBatchBoost,
  fillerConfigFromEnv,
} from "./ai-filler.service.js";

function make(ref: { now: number }) {
  return new GlobalAiAdmissionController({
    redis: undefined,
    now: () => ref.now,
    tpmPacingEnabled: true,
    tpmPacingBudgetPerMin: 85_000,
    tpmEstimateSafetyFactor: 1,
  });
}

type Priv = {
  learnedConcurrencyCap: number | null;
  learnedCapUntilMs: number;
  learnedCapCleanWindowAnchorMs: number;
  post429CleanSuccessStreak: number;
  rateMultiplier: number;
  backgroundSlotPenalty: number;
  learnedTpmBudgetPerMin: number | null;
};
const priv = (c: GlobalAiAdmissionController) => c as unknown as Priv;

describe("R33 probe clean window low-TPM exemption + tier2 p95 gate", () => {
  it("low-TPM noise 429 does not postpone slot-3 probe past clean window", async () => {
    const ref = { now: Date.now() };
    const c = make(ref);
    const r = await c.tryAcquire({ priority: "background", estimatedTokens: 5_000 });
    expect(r.granted).toBe(true);
    ref.now += 28_000;
    // Cap expired, clean window (30m) already satisfied from anchor.
    priv(c).learnedConcurrencyCap = 2;
    priv(c).learnedCapUntilMs = ref.now - 60_000;
    priv(c).learnedCapCleanWindowAnchorMs = ref.now - 31 * 60_000;
    // Noise 429 at conc<=2, tokensIn60s 5k << 50% of 85k budget.
    await c.recordRateLimitBackoff({ cooldownUntilMs: ref.now + 30_000 });
    // Past short cooldown, with a clean streak shown.
    ref.now += 3 * 60_000;
    priv(c).post429CleanSuccessStreak = 99;
    priv(c).rateMultiplier = 1;
    priv(c).backgroundSlotPenalty = 0;
    const limits = c.effectiveLimits("normal", ref.now);
    expect(limits.concurrencyCap.lastRateLimitLowTpmNoise).toBe(true);
    expect(limits.concurrencyCap.cleanRemainingMs).toBe(0);
    expect(limits.concurrencyCap.probeState).toBe("probe_ready");
    expect(limits.borrowBlockedReason).toBeNull();
  });

  it("near-line 429 still resets probe clean window", async () => {
    const ref = { now: Date.now() };
    const c = make(ref);
    for (const tokens of [29_000, 29_000]) {
      const r = await c.tryAcquire({ priority: "background", estimatedTokens: tokens });
      expect(r.granted).toBe(true);
      ref.now += 28_000;
    }
    priv(c).learnedTpmBudgetPerMin = 63_630; // 58k = near-line >=85% (R38)
    priv(c).learnedConcurrencyCap = 2;
    priv(c).learnedCapUntilMs = ref.now - 60_000;
    priv(c).learnedCapCleanWindowAnchorMs = ref.now - 31 * 60_000;
    await c.recordRateLimitBackoff({ cooldownUntilMs: ref.now + 30_000 });
    ref.now += 3 * 60_000;
    priv(c).post429CleanSuccessStreak = 99;
    priv(c).rateMultiplier = 1;
    priv(c).backgroundSlotPenalty = 0;
    const limits = c.effectiveLimits("normal", ref.now);
    expect(limits.concurrencyCap.lastRateLimitLowTpmNoise).toBe(false);
    expect(limits.concurrencyCap.probeState).toBe("waiting_clean_window");
  });

  it("tier2 p95 gate defaults 90s, env rolls back to 75s, severe line intact", () => {
    const base = {
      effectiveBgConcurrency: 2,
      learnedConcurrencyCap: 2,
      quotaState: "normal" as const,
      cooldownActive: false,
      splitRate15m: 0.02,
      requests15m: 39,
      successRate: 0.9995,
      attemptsToday: 500,
      latencySamples15m: 32,
    };
    const cfg = fillerConfigFromEnv({});
    expect(cfg.boostTier2P95GateMs).toBe(90_000);
    const at88 = evaluateConcurrencyCapBatchBoost({
      cfg, ...base, upstreamP95Ms: 88_000,
    });
    expect(at88.boostTier).toBe(2);
    const at95 = evaluateConcurrencyCapBatchBoost({
      cfg, ...base, upstreamP95Ms: 95_000,
    });
    expect(at95.boostTier).toBe(1);
    expect(at95.tier2BlockedReason).toBe("tier2_p95");
    const rolledBack = evaluateConcurrencyCapBatchBoost({
      cfg: fillerConfigFromEnv({ AI_FILLER_BOOST_TIER2_P95_GATE_MS: "75000" }),
      ...base, upstreamP95Ms: 88_000,
    });
    expect(rolledBack.boostTier).toBe(1);
    expect(rolledBack.tier2BlockedReason).toBe("tier2_p95");
  });
});
