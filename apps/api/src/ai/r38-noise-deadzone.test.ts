import { describe, expect, it } from "vitest";
import { GlobalAiAdmissionController } from "./ai-global-admission.js";

// R38: production 2027-01-01 learned budget 50,805; conc2 steady TPM
// 27-41k (53-81% of budget). Old noise rule (<50% budget) + near-line
// relearn (>=40k and >=85%) left a dead zone where every 429 dropped a
// slot but taught nothing. Noise now = below near-line.
function make(ref: { now: number }) {
  return new GlobalAiAdmissionController({
    redis: undefined,
    now: () => ref.now,
    tpmPacingEnabled: true,
    tpmPacingBudgetPerMin: 50_805,
    tpmEstimateSafetyFactor: 1,
    tpmRelearnAny429Enabled: true,
  });
}

type Priv = { backgroundSlotPenalty: number; rampCurrentSlots: number };
const priv = (c: GlobalAiAdmissionController) => c as unknown as Priv;

describe("R38 noise dead zone", () => {
  it("429 at 69% of learned budget: noise, slot kept, skipped counted", async () => {
    const ref = { now: Date.now() };
    const c = make(ref);
    const r = await c.tryAcquire({ priority: "background", estimatedTokens: 35_000 });
    expect(r.granted).toBe(true);
    ref.now += 10_000;
    priv(c).rampCurrentSlots = 2;
    await c.recordRateLimitBackoff({
      cooldownUntilMs: ref.now + 30_000,
      throttleMultiplier: 0.8,
      dropBackgroundSlot: true,
    });
    expect(priv(c).backgroundSlotPenalty).toBe(0);
    expect(priv(c).rampCurrentSlots).toBe(2);
    const limits = c.effectiveLimits("normal", ref.now);
    expect(limits.concurrencyCap.lastRateLimitLowTpmNoise).toBe(true);
    expect(limits.concurrencyCap.noiseSlotPenaltySkippedCount).toBe(1);
  });

  it("near-line 429 (>=40k and >=85% budget): full penalty kept", async () => {
    const ref = { now: Date.now() };
    const c = make(ref);
    const r = await c.tryAcquire({ priority: "background", estimatedTokens: 45_000 });
    expect(r.granted).toBe(true);
    ref.now += 10_000;
    priv(c).rampCurrentSlots = 2;
    await c.recordRateLimitBackoff({
      cooldownUntilMs: ref.now + 30_000,
      throttleMultiplier: 0.8,
      dropBackgroundSlot: true,
    });
    expect(priv(c).backgroundSlotPenalty).toBe(1);
    expect(priv(c).rampCurrentSlots).toBe(1);
    const limits = c.effectiveLimits("normal", ref.now);
    expect(limits.concurrencyCap.lastRateLimitLowTpmNoise).toBe(false);
    expect(limits.concurrencyCap.noiseSlotPenaltySkippedCount).toBe(0);
  });
});
