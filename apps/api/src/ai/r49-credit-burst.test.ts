import { describe, expect, it } from "vitest";
import { GlobalAiAdmissionController } from "./ai-global-admission.js";
import { readAiOpsSwitches } from "./ai-ops-switches.js";

function make(ref: { now: number }, extra: Record<string, unknown> = {}) {
  return new GlobalAiAdmissionController({
    redis: undefined,
    now: () => ref.now,
    tpmPacingEnabled: true,
    tpmPacingBudgetPerMin: 85_000,
    tpmEstimateSafetyFactor: 1.3,
    ...extra,
  });
}

describe("R49 burst-429 credit preservation + conc3 cap 0.90", () => {
  it("cap delta switch defaults 0.025, env 0.05 restores R49 cap", () => {
    expect(readAiOpsSwitches({}).tpmConc3FactorStepUpCapDelta).toBe(0.025);
    expect(
      readAiOpsSwitches({ AI_TPM_CONC3_FACTOR_STEP_UP_CAP_DELTA: "0.05" })
        .tpmConc3FactorStepUpCapDelta,
    ).toBe(0.05);
    expect(
      readAiOpsSwitches({ AI_TPM_CONC3_FACTOR_STEP_UP_CAP_DELTA: "9" })
        .tpmConc3FactorStepUpCapDelta,
    ).toBe(0.025);
  });

  it("burst second 429 (3.7s later) keeps earned credit: 1.2 / 0.875", async () => {
    const ref = { now: Date.now() };
    const c = make(ref);
    await c.recordRateLimitBackoff({ cooldownUntilMs: ref.now + 120_000 });
    ref.now += 8 * 60 * 60_000;
    expect(c.effectiveTpmEstimateSafetyFactor(ref.now)).toBe(1.1); // R53 floor step
    expect(c.effectiveTpmConc3BudgetFactor(ref.now)).toBe(0.875);
    // Production 2027-01-01 07:38 UTC: two conc3 429s 3.7s apart.
    await c.recordRateLimitBackoff({ cooldownUntilMs: ref.now + 300_000 });
    ref.now += 3_700;
    await c.recordRateLimitBackoff({ cooldownUntilMs: ref.now + 300_000 });
    expect(c.tpmPacingSnapshot(ref.now).tpmSafetySnapbackCreditMs).toBe(
      3_600_000,
    );
    expect(c.effectiveTpmEstimateSafetyFactor(ref.now)).toBe(1.2);
    // Intermediate step survives for the post-probe conc3 window.
    expect(c.effectiveTpmConc3BudgetFactor(ref.now)).toBe(0.875);
    ref.now += 60 * 60_000;
    expect(c.effectiveTpmConc3BudgetFactor(ref.now)).toBe(0.875);
  });

  it("genuine repeat 429 after burst window still wipes credit", async () => {
    const ref = { now: Date.now() };
    const c = make(ref);
    await c.recordRateLimitBackoff({ cooldownUntilMs: ref.now + 120_000 });
    ref.now += 8 * 60 * 60_000;
    await c.recordRateLimitBackoff({ cooldownUntilMs: ref.now + 300_000 });
    ref.now += 3_700;
    await c.recordRateLimitBackoff({ cooldownUntilMs: ref.now + 300_000 });
    expect(c.effectiveTpmEstimateSafetyFactor(ref.now)).toBe(1.2);
    ref.now += 30 * 60_000;
    await c.recordRateLimitBackoff({ cooldownUntilMs: ref.now + 300_000 });
    expect(c.tpmPacingSnapshot(ref.now).tpmSafetySnapbackCreditMs).toBe(0);
    expect(c.effectiveTpmEstimateSafetyFactor(ref.now)).toBe(1.3);
    expect(c.effectiveTpmConc3BudgetFactor(ref.now)).toBe(0.85);
  });
});
