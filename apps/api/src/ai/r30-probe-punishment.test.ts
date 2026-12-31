import { describe, expect, it } from "vitest";
import { GlobalAiAdmissionController } from "./ai-global-admission.js";
import { readAiOpsSwitches } from "./ai-ops-switches.js";

function make(ref: { now: number }, extra: Record<string, unknown> = {}) {
  return new GlobalAiAdmissionController({
    redis: undefined,
    now: () => ref.now,
    tpmPacingEnabled: true,
    tpmPacingBudgetPerMin: 85_000,
    tpmEstimateSafetyFactor: 1,
    ...extra,
  });
}

async function fill(
  c: GlobalAiAdmissionController,
  ref: { now: number },
  tokens: number,
) {
  const r = await c.tryAcquire({ priority: "background", estimatedTokens: tokens });
  expect(r.granted).toBe(true);
  ref.now += 28_000;
}

type Priv = {
  learnedTpmBudgetPerMin: number | null;
  learnedConcurrencyCap: number | null;
  learnedCapProbeLeaseId: string | null;
  learnedCapFailures: number;
  learnedCapUntilMs: number;
  learnedCapCleanWindowAnchorMs: number;
};
const priv = (c: GlobalAiAdmissionController) => c as unknown as Priv;

describe("R30 probe 429 triple-punishment fix", () => {
  it("max hold default is 135m, env can restore 240m", () => {
    expect(readAiOpsSwitches({}).concurrencyCapMaxHoldMs).toBe(135 * 60_000);
    expect(
      readAiOpsSwitches({ AI_CONCURRENCY_CAP_MAX_HOLD_MS: "14400000" })
        .concurrencyCapMaxHoldMs,
    ).toBe(240 * 60_000);
  });

  it("conc3 probe 429 far from TPM line does not cut budget or set line", async () => {
    const ref = { now: Date.now() };
    const c = make(ref);
    await fill(c, ref, 29_000);
    await fill(c, ref, 29_000); // rolling 58k vs budget 85k (68%)
    priv(c).learnedTpmBudgetPerMin = 85_000;
    priv(c).learnedConcurrencyCap = 2;
    priv(c).learnedCapProbeLeaseId = "probe-1";
    await c.recordRateLimitBackoff({ cooldownUntilMs: ref.now + 30_000 });
    const snap = c.tpmPacingSnapshot(ref.now);
    expect(snap.learnedTpmBudgetPerMin).toBe(85_000);
    expect(snap.tpmLine429Tpm).toBeNull();
    expect(snap.tpmRelearnAny429Count).toBe(0);
    expect(snap.tpmRelearnFarFromLineSkippedCount).toBe(1);
    // cap itself still learned, hold within 135m cap
    expect(priv(c).learnedConcurrencyCap).toBe(2);
    expect(priv(c).learnedCapUntilMs - ref.now).toBeLessThanOrEqual(135 * 60_000);
  });

  it("conc3 probe 429 near the line still relearns budget", async () => {
    const ref = { now: Date.now() };
    const c = make(ref);
    await fill(c, ref, 29_000);
    await fill(c, ref, 29_000); // rolling 58k vs learned 63.6k (>=85%)
    priv(c).learnedTpmBudgetPerMin = 63_630;
    priv(c).learnedConcurrencyCap = 2;
    priv(c).learnedCapProbeLeaseId = "probe-1";
    await c.recordRateLimitBackoff({ cooldownUntilMs: ref.now + 30_000 });
    const snap = c.tpmPacingSnapshot(ref.now);
    expect(snap.learnedTpmBudgetPerMin).toBe(Math.floor(58_000 * 0.95));
    expect(snap.tpmLine429Tpm).toBe(58_000);
    expect(snap.tpmRelearnFarFromLineSkippedCount).toBe(0);
  });

  it("repeated probe failures never hold beyond 135m", async () => {
    const ref = { now: Date.now() };
    const c = make(ref);
    await fill(c, ref, 10_000);
    priv(c).learnedConcurrencyCap = 2;
    priv(c).learnedCapFailures = 2;
    priv(c).learnedCapProbeLeaseId = "probe-1";
    await c.recordRateLimitBackoff({ cooldownUntilMs: ref.now + 30_000 });
    expect(priv(c).learnedCapFailures).toBe(3);
    expect(priv(c).learnedCapUntilMs - ref.now).toBe(135 * 60_000);
  });

  it("low-TPM conc<=2 429 does not reset clean-window anchor", async () => {
    const ref = { now: Date.now() };
    const c = make(ref);
    await fill(c, ref, 5_000); // tokensIn60s 5k << 50% of 85k
    priv(c).learnedConcurrencyCap = 2;
    const anchor = ref.now - 20 * 60_000;
    priv(c).learnedCapCleanWindowAnchorMs = anchor;
    await c.recordRateLimitBackoff({ cooldownUntilMs: ref.now + 30_000 });
    expect(priv(c).learnedCapCleanWindowAnchorMs).toBe(anchor);
  });

  it("near-line conc<=2 429 still resets clean-window anchor", async () => {
    const ref = { now: Date.now() };
    const c = make(ref);
    await fill(c, ref, 29_000);
    await fill(c, ref, 29_000); // 58k vs learned 63.6k = near-line (>=85%, R38)
    priv(c).learnedTpmBudgetPerMin = 63_630;
    priv(c).learnedConcurrencyCap = 2;
    priv(c).learnedCapCleanWindowAnchorMs = ref.now - 20 * 60_000;
    await c.recordRateLimitBackoff({ cooldownUntilMs: ref.now + 30_000 });
    expect(priv(c).learnedCapCleanWindowAnchorMs).toBeGreaterThanOrEqual(ref.now);
  });
});
