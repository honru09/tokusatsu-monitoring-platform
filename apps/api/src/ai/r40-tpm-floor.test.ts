import { describe, expect, it } from "vitest";
import { GlobalAiAdmissionController } from "./ai-global-admission.js";
import { readAiOpsSwitches } from "./ai-ops-switches.js";

// R40: provider degraded below the old 45k learned-budget floor.
// Production 2027-01-01 08:20 JST: line 40,369, learned budget pinned at
// floor 45,000 (above the line), lineCap 39,561, recent429 5/15m,
// rate1h ~30M/day, utilVsEffBg 0.34. The budget could never learn under
// the line, so pacing kept admitting up to 45k and 429s repeated.
// Floor drops to 30k (env rollback =45000) and near-line loses its
// absolute >=40k leg, which only bound when budget < ~47k — exactly
// where downward learning must continue. Noise uses the same predicate.
function make(ref: { now: number }, floor?: number) {
  return new GlobalAiAdmissionController({
    redis: undefined,
    now: () => ref.now,
    tpmPacingEnabled: true,
    tpmPacingBudgetPerMin: 85_000,
    tpmEstimateSafetyFactor: 1,
    tpmRelearnAny429Enabled: true,
    ...(floor !== undefined ? { tpmLearnedBudgetFloorPerMin: floor } : {}),
  });
}

type Priv = {
  learnedTpmBudgetPerMin: number | null;
  rateMultiplier: number;
};
const priv = (c: GlobalAiAdmissionController) => c as unknown as Priv;

async function acquireAnd429(
  c: GlobalAiAdmissionController,
  ref: { now: number },
  estimatedTokens: number,
) {
  const r = await c.tryAcquire({ priority: "background", estimatedTokens });
  expect(r.granted).toBe(true);
  ref.now += 5_000;
  await c.recordRateLimitBackoff({
    cooldownUntilMs: ref.now + 30_000,
    throttleMultiplier: 0.8,
    dropBackgroundSlot: true,
  });
}

describe("R40 learned TPM budget floor", () => {
  it("near-line 429 below old 45k floor learns under the line", async () => {
    const ref = { now: Date.now() };
    const c = make(ref);
    priv(c).learnedTpmBudgetPerMin = 45_000;
    // rolling 40,369 = production line; >= 85% of 45k
    await acquireAnd429(c, ref, 40_369);
    expect(priv(c).learnedTpmBudgetPerMin).toBe(Math.floor(40_369 * 0.95));
    expect(c.tpmPacingSnapshot(ref.now).tpmLearnedBudgetFloorPerMin).toBe(30_000);
  });

  it("learning continues below 40k once budget is low (no absolute leg)", async () => {
    const ref = { now: Date.now() };
    const c = make(ref);
    priv(c).learnedTpmBudgetPerMin = 38_350;
    // rolling 34k < 40k absolute, but >= 85% of 38,350 = 32,597
    await acquireAnd429(c, ref, 34_000);
    expect(priv(c).learnedTpmBudgetPerMin).toBe(Math.floor(34_000 * 0.95));
    // near-line, not noise: throttle still applies
    expect(priv(c).rateMultiplier).toBe(0.8);
  });

  it("below near-line at low budget is still noise (aligned predicate)", async () => {
    const ref = { now: Date.now() };
    const c = make(ref);
    priv(c).learnedTpmBudgetPerMin = 38_350;
    await acquireAnd429(c, ref, 20_000);
    expect(priv(c).learnedTpmBudgetPerMin).toBe(38_350);
    expect(priv(c).rateMultiplier).toBe(1);
  });

  it("floor still bounds learning; env rollback restores 45k", async () => {
    const ref = { now: Date.now() };
    const c = make(ref, 45_000);
    priv(c).learnedTpmBudgetPerMin = 45_000;
    await acquireAnd429(c, ref, 40_369);
    expect(priv(c).learnedTpmBudgetPerMin).toBe(45_000);
    expect(readAiOpsSwitches({}).tpmLearnedBudgetFloorPerMin).toBe(30_000);
    expect(
      readAiOpsSwitches({ AI_TPM_LEARNED_BUDGET_FLOOR_PER_MIN: "45000" })
        .tpmLearnedBudgetFloorPerMin,
    ).toBe(45_000);
  });
});
