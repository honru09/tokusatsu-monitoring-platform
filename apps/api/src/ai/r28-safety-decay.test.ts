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

describe("R28 TPM estimate safety factor clean-window decay", () => {
  it("stays at base with no recorded 429 (conservative)", () => {
    const ref = { now: Date.now() };
    const c = make(ref);
    expect(c.effectiveTpmEstimateSafetyFactor(ref.now)).toBe(1.3);
    expect(c.tpmPacingSnapshot(ref.now).tpmEstimateSafetyCleanMs).toBeNull();
  });

  it("decays 0.05 per 30 clean minutes to floor 1.15, snaps back on 429", async () => {
    const ref = { now: Date.now() };
    const c = make(ref);
    await c.recordRateLimitBackoff({ cooldownUntilMs: ref.now + 120_000 });
    expect(c.effectiveTpmEstimateSafetyFactor(ref.now)).toBe(1.3);
    ref.now += 30 * 60_000;
    expect(c.effectiveTpmEstimateSafetyFactor(ref.now)).toBe(1.25);
    ref.now += 30 * 60_000;
    expect(c.effectiveTpmEstimateSafetyFactor(ref.now)).toBe(1.2);
    ref.now += 60 * 60_000;
    expect(c.effectiveTpmEstimateSafetyFactor(ref.now)).toBe(1.15);
    ref.now += 6 * 60 * 60_000;
    // R53: >=180 clean minutes steps the floor to 1.10.
    expect(c.effectiveTpmEstimateSafetyFactor(ref.now)).toBe(1.1);
    const snap = c.tpmPacingSnapshot(ref.now);
    expect(snap.tpmEstimateSafetyFactor).toBe(1.3);
    expect(snap.tpmEstimateSafetyFactorEffective).toBe(1.1);
    expect(snap.tpmEstimateSafetyCleanMs).toBeGreaterThan(0);
    await c.recordRateLimitBackoff({ cooldownUntilMs: ref.now + 120_000 });
    // R29: >=2h clean before this 429 earns 60m credit -> partial snapback.
    expect(c.effectiveTpmEstimateSafetyFactor(ref.now)).toBe(1.2);
  });

  it("env-pinned factor at/below floor never decays", async () => {
    const ref = { now: Date.now() };
    const c = make(ref, 1.1);
    await c.recordRateLimitBackoff({ cooldownUntilMs: ref.now + 120_000 });
    ref.now += 6 * 60 * 60_000;
    expect(c.effectiveTpmEstimateSafetyFactor(ref.now)).toBe(1.1);
  });

  it("reservation uses decayed factor after long clean window", async () => {
    const ref = { now: Date.now() };
    const c = make(ref);
    await c.recordRateLimitBackoff({ cooldownUntilMs: ref.now + 120_000 });
    ref.now += 3 * 60 * 60_000;
    const r = await c.tryAcquire({
      priority: "background",
      estimatedTokens: 20_000,
    });
    expect(r.granted).toBe(true);
    expect(c.tpmPacingSnapshot(ref.now).rollingTpm60s).toBe(22_000); // R53 floor 1.10 at 3h clean
  });
});
