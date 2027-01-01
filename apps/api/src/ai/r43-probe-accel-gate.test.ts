import { describe, expect, it } from "vitest";
import { GlobalAiAdmissionController } from "./ai-global-admission.js";
import { evaluateFillerDispatchGate } from "./ai-filler.service.js";

// R43: production 2027-01-01 01:24 UTC: budget 31,500 -> 33,075 (+5%)
// after ~70m clean with peak rolling TPM 38,786 and zero 429 — recovery
// step-bound at +5%/30m. Same window: pacing interval 30s, avg service
// ~35s, gate dispatched 3 in flight, p95 queue wait 142s/150s budget,
// queue timeouts 5/15m, split15 peaked 0.107 -> tier0, avg conc 0.85.
function make(ref: { now: number }, relearn = true) {
  return new GlobalAiAdmissionController({
    redis: undefined,
    now: () => ref.now,
    tpmPacingEnabled: true,
    tpmPacingBudgetPerMin: 85_000,
    tpmEstimateSafetyFactor: 1.3,
    tpmRelearnAny429Enabled: relearn,
  });
}

type Priv = {
  learnedTpmBudgetPerMin: number | null;
  learnedTpmTriggeredAtMs: number;
  learnedTpmLastAdjustAtMs: number;
  lastRateLimitAtMs: number;
};
const priv = (c: GlobalAiAdmissionController) => c as unknown as Priv;

function seed(c: GlobalAiAdmissionController, ref: { now: number }, budget = 31_500) {
  const p = priv(c);
  p.learnedTpmBudgetPerMin = budget;
  p.learnedTpmTriggeredAtMs = ref.now;
  p.learnedTpmLastAdjustAtMs = ref.now;
  p.lastRateLimitAtMs = ref.now;
}

describe("R43 probe-up acceleration", () => {
  it("clean >= 60m earns +10% step", () => {
    const ref = { now: Date.now() };
    const c = make(ref);
    seed(c, ref);
    ref.now += 61 * 60_000;
    const snap = c.tpmPacingSnapshot(ref.now);
    expect(snap.budgetPerMin).toBe(31_500 + 3_150);
    expect(snap.tpmProbeUpAccelCount).toBe(1);
  });

  it("clean >= 120m earns +15% step", () => {
    const ref = { now: Date.now() };
    const c = make(ref);
    seed(c, ref);
    ref.now += 121 * 60_000;
    const snap = c.tpmPacingSnapshot(ref.now);
    expect(snap.budgetPerMin).toBe(31_500 + 4_725);
    expect(snap.tpmProbeUpAccelCount).toBe(1);
  });

  it("clean 30-60m keeps plain +5%", () => {
    const ref = { now: Date.now() };
    const c = make(ref);
    seed(c, ref);
    ref.now += 31 * 60_000;
    const snap = c.tpmPacingSnapshot(ref.now);
    expect(snap.budgetPerMin).toBe(33_075);
    expect(snap.tpmProbeUpAccelCount).toBe(0);
  });

  it("rollback switch keeps +5% even after long clean", () => {
    const ref = { now: Date.now() };
    const c = make(ref, false);
    seed(c, ref);
    ref.now += 121 * 60_000;
    const snap = c.tpmPacingSnapshot(ref.now);
    expect(snap.budgetPerMin).toBe(33_075);
    expect(snap.tpmProbeUpAccelCount).toBe(0);
  });
});

describe("R43 pacing-bound in-flight cap", () => {
  const base = {
    enabled: true,
    cooldownActive: false,
    liveEffectiveBg: 3,
    externalActive: 0,
    queuedWaiters: 0,
    queueBuffer: 1,
    maxEstQueueWaitMs: 60_000,
  };

  it("interval 30s service 35s caps in-flight at 2", () => {
    const d = evaluateFillerDispatchGate({
      ...base,
      activeDispatchCount: 2,
      avgServiceMs: 35_000,
      pacingIntervalMs: 30_000,
    });
    expect(d.pacingBound).toBe(true);
    expect(d.maxInFlightAndQueued).toBe(2);
    expect(d.allowed).toBe(false);
    expect(d.reason).toBe("slot_queue_full");
  });

  it("long service still feeds 3 in flight", () => {
    const d = evaluateFillerDispatchGate({
      ...base,
      activeDispatchCount: 2,
      avgServiceMs: 80_000,
      pacingIntervalMs: 30_000,
    });
    expect(d.maxInFlightAndQueued).toBe(3);
    expect(d.allowed).toBe(true);
  });

  it("not pacing-bound keeps effBg+buffer", () => {
    const d = evaluateFillerDispatchGate({
      ...base,
      activeDispatchCount: 3,
      avgServiceMs: 90_000,
      pacingIntervalMs: 10_000,
    });
    expect(d.pacingBound).toBe(false);
    expect(d.maxInFlightAndQueued).toBe(4);
    expect(d.allowed).toBe(true);
  });
});
