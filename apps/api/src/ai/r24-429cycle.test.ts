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

async function fill(c: GlobalAiAdmissionController, ref: { now: number }, tokens: number) {
  const r = await c.tryAcquire({ priority: "background", estimatedTokens: tokens });
  expect(r.granted).toBe(true);
  ref.now += 28_000;
}

describe("R24 switches", () => {
  it("defaults and env rollback", () => {
    const d = readAiOpsSwitches({});
    expect(d.tpmConc3BudgetFactor).toBe(0.85);
    expect(d.tpmRelearnAny429Enabled).toBe(true);
    expect(d.tpmLineHoldMs).toBe(180 * 60_000);
    const r = readAiOpsSwitches({
      AI_TPM_CONC3_BUDGET_FACTOR: "1",
      AI_TPM_RELEARN_ANY_429_ENABLED: "false",
      AI_TPM_LINE_HOLD_MIN: "0",
    });
    expect(r.tpmConc3BudgetFactor).toBe(1);
    expect(r.tpmRelearnAny429Enabled).toBe(false);
    expect(r.tpmLineHoldMs).toBe(0);
    expect(readAiOpsSwitches({ AI_TPM_CONC3_BUDGET_FACTOR: "0.1" }).tpmConc3BudgetFactor).toBe(0.85);
  });
});

describe("R24 relearn on any near-line 429", () => {
  async function seeded(extra: Record<string, unknown> = {}) {
    const ref = { now: Date.now() };
    const c = make(ref, extra);
    // 1 lease in flight (conc 1), rolling ~ 58k tokens in the window
    await fill(c, ref, 29_000);
    await fill(c, ref, 29_000);
    return { ref, c };
  }

  it("429 at concurrency<=2 with rolling near budget lowers learned budget", async () => {
    const { ref, c } = await seeded();
    c.setTpmPacingPolicy({ budgetPerMin: 85_000 });
    // seed a learned budget 63.6k (post probe-up), rolling 58k >= 85%
    (c as unknown as { learnedTpmBudgetPerMin: number }).learnedTpmBudgetPerMin = 63_630;
    await c.recordRateLimitBackoff({ cooldownUntilMs: ref.now + 30_000 });
    const snap = c.tpmPacingSnapshot(ref.now);
    expect(snap.learnedTpmBudgetPerMin).toBe(Math.floor(58_000 * 0.95));
    expect(snap.tpmLastRelearnSource).toBe("near_line_any_concurrency");
    expect(snap.tpmRelearnAny429Count).toBe(1);
    expect(snap.tpmLine429Tpm).toBe(58_000);
  });

  it("429 with low rolling TPM is not a TPM signal", async () => {
    const ref = { now: Date.now() };
    const c = make(ref);
    await fill(c, ref, 10_000);
    (c as unknown as { learnedTpmBudgetPerMin: number }).learnedTpmBudgetPerMin = 60_000;
    await c.recordRateLimitBackoff({ cooldownUntilMs: ref.now + 30_000 });
    const snap = c.tpmPacingSnapshot(ref.now);
    expect(snap.learnedTpmBudgetPerMin).toBe(60_000);
    expect(snap.tpmRelearnAny429Count).toBe(0);
    expect(snap.tpmLine429Tpm).toBeNull();
  });

  it("env rollback restores legacy behaviour (no learning at conc<3)", async () => {
    const { ref, c } = await seeded({ tpmRelearnAny429Enabled: false });
    (c as unknown as { learnedTpmBudgetPerMin: number }).learnedTpmBudgetPerMin = 63_630;
    await c.recordRateLimitBackoff({ cooldownUntilMs: ref.now + 30_000 });
    const snap = c.tpmPacingSnapshot(ref.now);
    expect(snap.learnedTpmBudgetPerMin).toBe(63_630);
    expect(snap.tpmLine429Tpm).toBeNull();
  });
});

describe("R24 probe-up stops short of the 429 line", () => {
  it("caps probe-up at 98% of the observed line, then lifts after hold", async () => {
    const ref = { now: Date.now() };
    const c = make(ref, { tpmPacingBudgetPerMin: 65_000 });
    await fill(c, ref, 29_000);
    await fill(c, ref, 29_000);
    await c.recordRateLimitBackoff({ cooldownUntilMs: ref.now + 30_000 });
    const learned = Math.floor(58_000 * 0.95); // 55,100
    expect(c.tpmPacingSnapshot(ref.now).learnedTpmBudgetPerMin).toBe(learned);
    ref.now += 31 * 60_000;
    const s1 = c.tpmPacingSnapshot(ref.now);
    // +5% would be 57,855 > 98% line = 56,840 -> capped
    expect(s1.learnedTpmBudgetPerMin).toBe(Math.floor(58_000 * 0.98));
    expect(s1.tpmProbeUpLineCapPerMin).toBe(Math.floor(58_000 * 0.98));
    // next probe blocked by the cap while the line is fresh
    ref.now += 31 * 60_000;
    expect(c.tpmPacingSnapshot(ref.now).learnedTpmBudgetPerMin).toBe(Math.floor(58_000 * 0.98));
    // after 180m since the 429 the line expires and probing resumes
    ref.now += 120 * 60_000;
    const s3 = c.tpmPacingSnapshot(ref.now);
    expect(s3.tpmProbeUpLineCapPerMin).toBeNull();
    expect(s3.learnedTpmBudgetPerMin).toBeGreaterThan(Math.floor(58_000 * 0.98));
  });
});

describe("R24 concurrency-3 budget factor", () => {
  it("paces the 3rd concurrent lease against budget*0.85, not the full budget", async () => {
    const ref = { now: Date.now() };
    const c = make(ref, { tpmPacingBudgetPerMin: 60_000, tpmConc3BudgetFactor: 0.85 });
    // two leases already held (conc 2); rolling 44k
    await fill(c, ref, 22_000);
    await fill(c, ref, 22_000);
    // 3rd: 44k + 10k = 54k > 51k (0.85*60k) but <= 60k -> paced only because of the factor
    const third = await c.tryAcquire({ priority: "background", estimatedTokens: 10_000 });
    expect(third.granted).toBe(false);
    expect(c.tpmPacingSnapshot(ref.now).tpmConc3GateCount).toBe(1);

    const ref2 = { now: Date.now() };
    const c2 = make(ref2, { tpmPacingBudgetPerMin: 60_000, tpmConc3BudgetFactor: 1 });
    await fill(c2, ref2, 22_000);
    ref2.now += 20_000;
    await fill(c2, ref2, 22_000);
    ref2.now += 20_000;
    const third2 = await c2.tryAcquire({ priority: "background", estimatedTokens: 10_000 });
    expect(third2.granted).toBe(true);
  });

  it("2nd lease is not affected by the factor", async () => {
    const ref = { now: Date.now() };
    const c = make(ref, { tpmPacingBudgetPerMin: 60_000, tpmConc3BudgetFactor: 0.85 });
    await fill(c, ref, 22_000);
    const second = await c.tryAcquire({ priority: "background", estimatedTokens: 20_000 });
    expect(second.granted).toBe(true); // 42k <= 60k with only 1 active lease
  });
});
