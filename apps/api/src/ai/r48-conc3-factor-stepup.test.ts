import { describe, expect, it } from "vitest";
import { GlobalAiAdmissionController } from "./ai-global-admission.js";
import { readAiOpsSwitches } from "./ai-ops-switches.js";

function make(
  ref: { now: number },
  extra: Record<string, unknown> = {},
) {
  return new GlobalAiAdmissionController({
    redis: undefined,
    now: () => ref.now,
    tpmPacingEnabled: true,
    tpmPacingBudgetPerMin: 85_000,
    ...extra,
  });
}

describe("R48 conc3 budget factor clean-window step-up", () => {
  it("switch defaults on, env rollback parses false", () => {
    expect(readAiOpsSwitches({}).tpmConc3FactorStepUpEnabled).toBe(true);
    expect(
      readAiOpsSwitches({ AI_TPM_CONC3_FACTOR_STEP_UP_ENABLED: "false" })
        .tpmConc3FactorStepUpEnabled,
    ).toBe(false);
  });

  it("stays at base with no recorded 429 (conservative)", () => {
    const ref = { now: Date.now() };
    const c = make(ref);
    expect(c.effectiveTpmConc3BudgetFactor(ref.now)).toBe(0.85);
    expect(c.tpmPacingSnapshot(ref.now).tpmConc3BudgetFactorEffective).toBe(
      0.85,
    );
  });

  it("steps +0.025 per 60 clean minutes to R51 cap 0.875, snaps back on 429", async () => {
    const ref = { now: Date.now() };
    const c = make(ref);
    await c.recordRateLimitBackoff({ cooldownUntilMs: ref.now + 120_000 });
    expect(c.effectiveTpmConc3BudgetFactor(ref.now)).toBe(0.85);
    ref.now += 59 * 60_000;
    expect(c.effectiveTpmConc3BudgetFactor(ref.now)).toBe(0.85);
    ref.now += 1 * 60_000;
    expect(c.effectiveTpmConc3BudgetFactor(ref.now)).toBe(0.875);
    ref.now += 60 * 60_000;
    expect(c.effectiveTpmConc3BudgetFactor(ref.now)).toBe(0.875);
    ref.now += 60 * 60_000;
    // R51: 0.90 would exceed the base+0.025 cap (0.90 429'd after ~102m).
    expect(c.effectiveTpmConc3BudgetFactor(ref.now)).toBe(0.875);
    ref.now += 6 * 60 * 60_000;
    expect(c.effectiveTpmConc3BudgetFactor(ref.now)).toBe(0.875);
    const snap = c.tpmPacingSnapshot(ref.now);
    expect(snap.tpmConc3BudgetFactor).toBe(0.85);
    expect(snap.tpmConc3BudgetFactorEffective).toBe(0.875);
    await c.recordRateLimitBackoff({ cooldownUntilMs: ref.now + 120_000 });
    // >=2h clean earns the R29 60m credit: one step survives the snapback.
    expect(c.effectiveTpmConc3BudgetFactor(ref.now)).toBe(0.875);
  });

  it("disabled step-up pins the factor at base", async () => {
    const ref = { now: Date.now() };
    const c = make(ref, { tpmConc3FactorStepUpEnabled: false });
    await c.recordRateLimitBackoff({ cooldownUntilMs: ref.now + 120_000 });
    ref.now += 6 * 60 * 60_000;
    expect(c.effectiveTpmConc3BudgetFactor(ref.now)).toBe(0.85);
  });

  it("env-pinned base 1 never steps above 1", async () => {
    const ref = { now: Date.now() };
    const c = make(ref, { tpmConc3BudgetFactor: 1 });
    await c.recordRateLimitBackoff({ cooldownUntilMs: ref.now + 120_000 });
    ref.now += 6 * 60 * 60_000;
    expect(c.effectiveTpmConc3BudgetFactor(ref.now)).toBe(1);
  });
});
