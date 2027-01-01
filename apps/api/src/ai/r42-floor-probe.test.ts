import { describe, expect, it } from "vitest";
import { GlobalAiAdmissionController } from "./ai-global-admission.js";
import { evaluateFillerDispatchGate } from "./ai-filler.service.js";

// R42: floor-regime probe-up deadlock. Production 2027-01-01 00:22 UTC:
// learned budget pinned at the 30k floor, observed 429 line 29,158,
// lineCap 28,574 < budget, nextProbe 00:44 UTC — probe-up could never
// raise the budget during the 180m line hold, even after clean windows,
// so a healed provider had no recovery path and rate stayed ~20M/day.
// A single +5% step after a full clean window is allowed only in the
// floor regime; a fresh near-line 429 re-learns back to the floor.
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
  learnedTpmBudgetPerMin: number | null;
  learnedTpmTriggeredAtMs: number;
  learnedTpmLastAdjustAtMs: number;
  lastRateLimitAtMs: number;
  tpmLine429Tpm: number | null;
  tpmLine429AtMs: number;
};
const priv = (c: GlobalAiAdmissionController) => c as unknown as Priv;

function seedFloorLine(c: GlobalAiAdmissionController, ref: { now: number }, budget = 30_000) {
  const p = priv(c);
  p.learnedTpmBudgetPerMin = budget;
  p.tpmLine429Tpm = 29_158;
  p.tpmLine429AtMs = ref.now;
  p.learnedTpmTriggeredAtMs = ref.now;
  p.learnedTpmLastAdjustAtMs = ref.now;
  p.lastRateLimitAtMs = ref.now;
}

describe("R42 floor probe-up bypass", () => {
  it("floor budget probes +5% after clean window despite lineCap below budget", () => {
    const ref = { now: Date.now() };
    const c = make(ref);
    seedFloorLine(c, ref);
    ref.now += 31 * 60_000;
    const snap = c.tpmPacingSnapshot(ref.now);
    expect(snap.budgetPerMin).toBe(31_500);
    expect(snap.tpmProbeUpFloorBypassCount).toBe(1);
    expect(snap.tpmProbeUpLineCapPerMin).toBe(Math.floor(29_158 * 0.98));
  });

  it("no probe before the clean window elapses", () => {
    const ref = { now: Date.now() };
    const c = make(ref);
    seedFloorLine(c, ref);
    ref.now += 10 * 60_000;
    const snap = c.tpmPacingSnapshot(ref.now);
    expect(snap.budgetPerMin).toBe(30_000);
    expect(snap.tpmProbeUpFloorBypassCount).toBe(0);
  });

  it("above floor regime the line cap still binds (no bypass)", () => {
    const ref = { now: Date.now() };
    const c = make(ref);
    // budget 40k > floor*1.05, lineCap 28,574 < budget: R24 sawtooth guard
    seedFloorLine(c, ref, 40_000);
    ref.now += 31 * 60_000;
    const snap = c.tpmPacingSnapshot(ref.now);
    expect(snap.budgetPerMin).toBe(40_000);
    expect(snap.tpmProbeUpFloorBypassCount).toBe(0);
  });

  it("second step still bounded: one step per clean window", () => {
    const ref = { now: Date.now() };
    const c = make(ref);
    seedFloorLine(c, ref);
    ref.now += 31 * 60_000;
    expect(c.tpmPacingSnapshot(ref.now).budgetPerMin).toBe(31_500);
    // immediate re-snapshot: anchor refreshed, no second step
    expect(c.tpmPacingSnapshot(ref.now).budgetPerMin).toBe(31_500);
    // 31,500 = floor*1.05 boundary: one more step after another window,
    // then budget leaves the floor regime and line cap binds again.
    // R43: clean is now 62m, so the step accelerates to +10% (34,650).
    ref.now += 31 * 60_000;
    expect(c.tpmPacingSnapshot(ref.now).budgetPerMin).toBe(34_650);
    ref.now += 31 * 60_000;
    expect(c.tpmPacingSnapshot(ref.now).budgetPerMin).toBe(34_650);
  });
});

describe("R42 pacing-aware dispatch gate", () => {
  const base = {
    enabled: true,
    cooldownActive: false,
    liveEffectiveBg: 3,
    activeDispatchCount: 3,
    externalActive: 0,
    queuedWaiters: 0,
    queueBuffer: 1,
    avgServiceMs: 45_000,
    maxEstQueueWaitMs: 60_000,
  };

  it("pacing-bound: buffer drops to 0, fourth batch defers at filler", () => {
    // spacing 30s > service/effBg 15s (budget-floor regime)
    const d = evaluateFillerDispatchGate({ ...base, pacingIntervalMs: 30_000 });
    expect(d).toMatchObject({
      allowed: false,
      reason: "slot_queue_full",
      // R43: pacing-bound in-flight cap ceil(45s/30s)=2
      maxInFlightAndQueued: 2,
      pacingBound: true,
      pacingIntervalMs: 30_000,
      estimatedQueueWaitMs: 30_000,
    });
  });

  it("not pacing-bound: buffer and estimate unchanged", () => {
    const d = evaluateFillerDispatchGate({ ...base, pacingIntervalMs: 11_000 });
    expect(d).toMatchObject({
      allowed: true,
      reason: "ok",
      maxInFlightAndQueued: 4,
      pacingBound: false,
      estimatedQueueWaitMs: 15_000,
    });
  });

  it("no pacing info: legacy behavior", () => {
    const d = evaluateFillerDispatchGate(base);
    expect(d).toMatchObject({
      allowed: true,
      maxInFlightAndQueued: 4,
      pacingBound: false,
      pacingIntervalMs: 0,
    });
  });
});
