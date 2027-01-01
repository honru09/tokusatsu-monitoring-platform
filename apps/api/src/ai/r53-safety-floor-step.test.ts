import { describe, expect, it } from "vitest";
import { GlobalAiAdmissionController } from "./ai-global-admission.js";

function make(ref: { now: number }, factor = 1.3) {
  return new GlobalAiAdmissionController({
    redis: undefined,
    now: () => ref.now,
    tpmPacingEnabled: true,
    tpmPacingBudgetPerMin: 85_000,
    tpmEstimateSafetyFactor: factor,
  });
}

describe("R53 safety floor step after 3h clean", () => {
  it("floor stays 1.15 before 180 clean minutes, steps to 1.10 at/after", async () => {
    const ref = { now: Date.now() };
    const c = make(ref);
    await c.recordRateLimitBackoff({ cooldownUntilMs: ref.now + 120_000 });
    ref.now += 179 * 60_000;
    expect(c.effectiveTpmEstimateSafetyFactor(ref.now)).toBe(1.15);
    ref.now += 60_000;
    expect(c.effectiveTpmEstimateSafetyFactor(ref.now)).toBe(1.1);
    ref.now += 6 * 60 * 60_000;
    expect(c.effectiveTpmEstimateSafetyFactor(ref.now)).toBe(1.1);
  });

  it("new 429 after long clean keeps only earned credit (partial snapback)", async () => {
    const ref = { now: Date.now() };
    const c = make(ref);
    await c.recordRateLimitBackoff({ cooldownUntilMs: ref.now + 120_000 });
    ref.now += 4 * 60 * 60_000;
    expect(c.effectiveTpmEstimateSafetyFactor(ref.now)).toBe(1.1);
    await c.recordRateLimitBackoff({ cooldownUntilMs: ref.now + 120_000 });
    // R29 credit 60m -> base 1.3 - 0.05*2 = 1.2, floor step does not leak.
    expect(c.effectiveTpmEstimateSafetyFactor(ref.now)).toBe(1.2);
  });

  it("env-pinned base 1.15 never steps below pin", async () => {
    const ref = { now: Date.now() };
    const c = make(ref, 1.15);
    await c.recordRateLimitBackoff({ cooldownUntilMs: ref.now + 120_000 });
    ref.now += 6 * 60 * 60_000;
    expect(c.effectiveTpmEstimateSafetyFactor(ref.now)).toBe(1.15);
  });
});
