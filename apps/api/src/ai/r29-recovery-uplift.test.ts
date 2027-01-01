import { describe, expect, it } from "vitest";
import { GlobalAiAdmissionController } from "./ai-global-admission.js";
import { readAiOpsSwitches } from "./ai-ops-switches.js";
import {
  evaluateConcurrencyCapBatchBoost,
  fillerConfigFromEnv,
} from "./ai-filler.service.js";

function make(ref: { now: number }, creditMs?: number) {
  return new GlobalAiAdmissionController({
    redis: undefined,
    now: () => ref.now,
    tpmPacingEnabled: true,
    tpmPacingBudgetPerMin: 85_000,
    tpmEstimateSafetyFactor: 1.3,
    ...(creditMs === undefined ? {} : { tpmSafetySnapbackCreditMs: creditMs }),
  });
}

describe("R29 partial snapback + conc3 tier2 split gate", () => {
  it("long-clean 429 snaps factor to 1.2, decays to floor in 30m", async () => {
    const ref = { now: Date.now() };
    const c = make(ref);
    await c.recordRateLimitBackoff({ cooldownUntilMs: ref.now + 120_000 });
    ref.now += 8 * 60 * 60_000;
    expect(c.effectiveTpmEstimateSafetyFactor(ref.now)).toBe(1.1); // R53 floor step
    await c.recordRateLimitBackoff({ cooldownUntilMs: ref.now + 120_000 });
    expect(c.effectiveTpmEstimateSafetyFactor(ref.now)).toBe(1.2);
    expect(c.tpmPacingSnapshot(ref.now).tpmSafetySnapbackCreditMs).toBe(3_600_000);
    ref.now += 30 * 60_000;
    expect(c.effectiveTpmEstimateSafetyFactor(ref.now)).toBe(1.15);
  });

  it("repeat 429 inside 2h earns no credit (full snapback)", async () => {
    const ref = { now: Date.now() };
    const c = make(ref);
    await c.recordRateLimitBackoff({ cooldownUntilMs: ref.now + 120_000 });
    ref.now += 8 * 60 * 60_000;
    await c.recordRateLimitBackoff({ cooldownUntilMs: ref.now + 120_000 });
    expect(c.effectiveTpmEstimateSafetyFactor(ref.now)).toBe(1.2);
    ref.now += 30 * 60_000;
    await c.recordRateLimitBackoff({ cooldownUntilMs: ref.now + 120_000 });
    expect(c.effectiveTpmEstimateSafetyFactor(ref.now)).toBe(1.3);
    expect(c.tpmPacingSnapshot(ref.now).tpmSafetySnapbackCreditMs).toBe(0);
  });

  it("credit=0 env rollback restores full snapback", async () => {
    expect(readAiOpsSwitches({}).tpmSafetySnapbackCreditMs).toBe(3_600_000);
    expect(
      readAiOpsSwitches({ AI_TPM_SAFETY_SNAPBACK_CREDIT_MIN: "0" })
        .tpmSafetySnapbackCreditMs,
    ).toBe(0);
    const ref = { now: Date.now() };
    const c = make(ref, 0);
    await c.recordRateLimitBackoff({ cooldownUntilMs: ref.now + 120_000 });
    ref.now += 8 * 60 * 60_000;
    await c.recordRateLimitBackoff({ cooldownUntilMs: ref.now + 120_000 });
    expect(c.effectiveTpmEstimateSafetyFactor(ref.now)).toBe(1.3);
  });

  it("conc3 split15 0.038 stays tier2, 0.0638 degrades to tier1", () => {
    const base = {
      cfg: fillerConfigFromEnv({}),
      effectiveBgConcurrency: 3,
      learnedConcurrencyCap: null,
      quotaState: "normal" as const,
      cooldownActive: false,
      requests15m: 53,
      successRate: 0.999,
      attemptsToday: 500,
      upstreamP95Ms: 65_390,
      latencySamples15m: 53,
    };
    const ok = evaluateConcurrencyCapBatchBoost({ ...base, splitRate15m: 0.0377 });
    expect(ok.boostTier).toBe(2);
    expect(ok.reason).toBe("conc3_clean_boost");
    const mild = evaluateConcurrencyCapBatchBoost({ ...base, splitRate15m: 0.0638 });
    expect(mild.boostTier).toBe(1);
    expect(mild.tier2BlockedReason).toBe("conc3_split_rate");
  });
});
