import { describe, expect, it } from "vitest";
import { GlobalAiAdmissionController } from "./ai-global-admission.js";

function make(ref: { now: number }, relearn = true) {
  return new GlobalAiAdmissionController({
    redis: undefined,
    now: () => ref.now,
    tpmPacingEnabled: true,
    tpmPacingBudgetPerMin: 85_000,
    tpmEstimateSafetyFactor: 1,
    tpmRelearnAny429Enabled: relearn,
  });
}

type Priv = {
  learnedConcurrencyCap: number | null;
  learnedCapUntilMs: number;
  backgroundSlotPenalty: number;
  rampCurrentSlots: number;
  rampReason: string;
  rateMultiplier: number;
};
const priv = (c: GlobalAiAdmissionController) => c as unknown as Priv;

async function capped(ref: { now: number }, relearn = true) {
  const c = make(ref, relearn);
  const r = await c.tryAcquire({ priority: "background", estimatedTokens: 5_000 });
  expect(r.granted).toBe(true);
  ref.now += 28_000;
  priv(c).learnedConcurrencyCap = 2;
  priv(c).learnedCapUntilMs = ref.now + 60 * 60_000; // cap active
  priv(c).rampCurrentSlots = 2;
  priv(c).rampReason = "none";
  return c;
}

describe("R36 low-TPM noise 429 does not drop a background slot", () => {
  it("noise 429 while capped: no slot penalty, no ramp reset, no throttle (R39)", async () => {
    const ref = { now: Date.now() };
    const c = await capped(ref);
    await c.recordRateLimitBackoff({
      cooldownUntilMs: ref.now + 30_000,
      throttleMultiplier: 0.8,
      dropBackgroundSlot: true,
    });
    expect(priv(c).backgroundSlotPenalty).toBe(0);
    expect(priv(c).rampCurrentSlots).toBe(2);
    expect(priv(c).rampReason).toBe("none");
    expect(priv(c).rateMultiplier).toBe(1);
    const limits = c.effectiveLimits("normal", ref.now);
    expect(limits.concurrencyCap.lastRateLimitLowTpmNoise).toBe(true);
    expect(limits.concurrencyCap.noiseSlotPenaltySkippedCount).toBe(1);
  });

  it("R37 noise 429 while uncapped: no slot penalty, no ramp reset", async () => {
    const ref = { now: Date.now() };
    const c = make(ref);
    const r = await c.tryAcquire({ priority: "background", estimatedTokens: 5_000 });
    expect(r.granted).toBe(true);
    ref.now += 28_000;
    priv(c).rampCurrentSlots = 3;
    priv(c).rampReason = "none";
    await c.recordRateLimitBackoff({
      cooldownUntilMs: ref.now + 30_000,
      throttleMultiplier: 0.8,
      dropBackgroundSlot: true,
    });
    expect(priv(c).backgroundSlotPenalty).toBe(0);
    expect(priv(c).rampCurrentSlots).toBe(3);
    const limits = c.effectiveLimits("normal", ref.now);
    expect(limits.concurrencyCap.lastRateLimitLowTpmNoise).toBe(true);
    expect(limits.concurrencyCap.noiseSlotPenaltySkippedCount).toBe(1);
  });

  it("rollback flag off: noise classification disabled, slot penalty applies", async () => {
    const ref = { now: Date.now() };
    const c = await capped(ref, false);
    await c.recordRateLimitBackoff({
      cooldownUntilMs: ref.now + 30_000,
      throttleMultiplier: 0.8,
      dropBackgroundSlot: true,
    });
    expect(priv(c).backgroundSlotPenalty).toBe(1);
    expect(priv(c).rampCurrentSlots).toBe(1);
    const limits = c.effectiveLimits("normal", ref.now);
    expect(limits.concurrencyCap.noiseSlotPenaltySkippedCount).toBe(0);
  });
});
