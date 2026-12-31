import { describe, expect, it } from "vitest";
import { GlobalAiAdmissionController } from "./ai-global-admission.js";

// R39: production 2027-01-01 noise 429s every few minutes at conc2 pinned
// rateMultiplier at 0.512-0.8 in 29/55 samples (bgRpm 8->4-6, recovery held
// in rate_rebound), although a below-near-line 429 is not RPM evidence
// (effRpm ~1.8). Noise now skips the rateMultiplier throttle too (R36
// already skipped slot penalty + ramp reset). Cooldown stays, and the TPM
// probe-up / safety-factor clean clocks deliberately keep R21/R28/R29
// semantics: any 429 resets them, so budget does not probe up into a
// still-429ing provider.
function make(ref: { now: number }) {
  return new GlobalAiAdmissionController({
    redis: undefined,
    now: () => ref.now,
    tpmPacingEnabled: true,
    tpmPacingBudgetPerMin: 85_000,
    tpmEstimateSafetyFactor: 1.3,
    tpmRelearnAny429Enabled: true,
  });
}

type Priv = {
  rateMultiplier: number;
  backgroundSlotPenalty: number;
  learnedTpmBudgetPerMin: number | null;
  learnedTpmTriggeredAtMs: number;
  learnedTpmLastAdjustAtMs: number;
  lastRateLimitAtMs: number;
};
const priv = (c: GlobalAiAdmissionController) => c as unknown as Priv;

async function noise429(c: GlobalAiAdmissionController, ref: { now: number }) {
  const r = await c.tryAcquire({ priority: "background", estimatedTokens: 5_000 });
  expect(r.granted).toBe(true);
  ref.now += 10_000;
  await c.recordRateLimitBackoff({
    cooldownUntilMs: ref.now + 30_000,
    throttleMultiplier: 0.8,
    dropBackgroundSlot: true,
  });
}

describe("R39 noise 429 rate throttle exemption", () => {
  it("noise 429: rateMultiplier kept, skipped counted", async () => {
    const ref = { now: Date.now() };
    const c = make(ref);
    await noise429(c, ref);
    expect(priv(c).rateMultiplier).toBe(1);
    expect(priv(c).backgroundSlotPenalty).toBe(0);
    const limits = c.effectiveLimits("normal", ref.now);
    expect(limits.concurrencyCap.noiseRateThrottleSkippedCount).toBe(1);
  });

  it("repeated noise 429s do not compound the throttle", async () => {
    const ref = { now: Date.now() };
    const c = make(ref);
    await noise429(c, ref);
    ref.now += 120_000;
    await noise429(c, ref);
    expect(priv(c).rateMultiplier).toBe(1);
    const limits = c.effectiveLimits("normal", ref.now);
    expect(limits.concurrencyCap.noiseRateThrottleSkippedCount).toBe(2);
  });

  it("near-line 429: throttle still applies", async () => {
    const ref = { now: Date.now() };
    const c = make(ref);
    priv(c).learnedTpmBudgetPerMin = 50_805;
    const r = await c.tryAcquire({ priority: "background", estimatedTokens: 45_000 });
    expect(r.granted).toBe(true);
    ref.now += 10_000;
    await c.recordRateLimitBackoff({
      cooldownUntilMs: ref.now + 30_000,
      throttleMultiplier: 0.8,
      dropBackgroundSlot: true,
    });
    expect(priv(c).rateMultiplier).toBe(0.8);
    const limits = c.effectiveLimits("normal", ref.now);
    expect(limits.concurrencyCap.noiseRateThrottleSkippedCount).toBe(0);
  });

  it("TPM clocks stay conservative: noise 429 still resets probe-up clean window", async () => {
    const ref = { now: Date.now() };
    const c = make(ref);
    priv(c).learnedTpmBudgetPerMin = 45_000;
    priv(c).learnedTpmTriggeredAtMs = ref.now - 40 * 60_000;
    priv(c).learnedTpmLastAdjustAtMs = ref.now - 40 * 60_000;
    priv(c).lastRateLimitAtMs = ref.now - 40 * 60_000;
    await noise429(c, ref);
    const snap = c.tpmPacingSnapshot(ref.now);
    expect(snap.learnedTpmBudgetPerMin).toBe(45_000); // no probe-up into 429s
    expect(snap.tpmEstimateSafetyFactorEffective).toBe(1.3); // snapback kept
  });
});
