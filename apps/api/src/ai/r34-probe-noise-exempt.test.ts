import { describe, expect, it } from "vitest";
import { GlobalAiAdmissionController } from "./ai-global-admission.js";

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
};
const priv = (c: GlobalAiAdmissionController) => c as unknown as Priv;

async function noise429AtCapExpiry(ref: { now: number }) {
  const c = make(ref);
  const r = await c.tryAcquire({ priority: "background", estimatedTokens: 5_000 });
  expect(r.granted).toBe(true);
  ref.now += 28_000;
  priv(c).learnedConcurrencyCap = 2;
  priv(c).learnedCapUntilMs = ref.now - 60_000; // cap hold expired
  // Clean window NOT satisfied: anchor only 5m old (periodic conc<=2 429s
  // kept resetting it in production).
  priv(c).learnedCapCleanWindowAnchorMs = ref.now - 5 * 60_000;
  await c.recordRateLimitBackoff({ cooldownUntilMs: ref.now + 30_000 });
  ref.now += 3 * 60_000; // local cooldown over, still inside 15m 429 window
  priv(c).rateMultiplier = 1;
  priv(c).backgroundSlotPenalty = 0;
  return c;
}

describe("R34 probe fires at cap expiry despite periodic low-TPM noise 429s", () => {
  it("noise 429 + clean streak opens probe even with clean window unsatisfied", async () => {
    const ref = { now: Date.now() };
    const c = await noise429AtCapExpiry(ref);
    priv(c).post429CleanSuccessStreak = 3;
    const limits = c.effectiveLimits("normal", ref.now);
    expect(limits.concurrencyCap.lastRateLimitLowTpmNoise).toBe(true);
    expect(limits.concurrencyCap.cleanRemainingMs).toBeGreaterThan(0);
    expect(limits.concurrencyCap.probeState).toBe("probe_ready");
    expect(limits.borrowBlockedReason).toBeNull();
  });

  it("without a clean streak the probe still waits", async () => {
    const ref = { now: Date.now() };
    const c = await noise429AtCapExpiry(ref);
    priv(c).post429CleanSuccessStreak = 0;
    const limits = c.effectiveLimits("normal", ref.now);
    expect(limits.concurrencyCap.probeState).toBe("waiting_clean_window");
  });
});
