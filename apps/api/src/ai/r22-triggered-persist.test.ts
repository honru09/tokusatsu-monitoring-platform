import { describe, expect, it } from "vitest";
import { GlobalAiAdmissionController } from "./ai-global-admission.js";

function harness(initial: Record<string, unknown>) {
  const store = new Map<string, string>();
  let stored = JSON.stringify(initial);
  const sets: Array<{ value: string; ttl: number }> = [];
  const redis = {
    eval: async (...args: unknown[]) => {
      if (String(args[0]).includes("SET")) {
        stored = String(args[3]);
        sets.push({ value: stored, ttl: Number(args[4]) });
        return "OK";
      }
      return stored;
    },
  };
  return { redis, sets, getStored: () => JSON.parse(stored) as Record<string, unknown> };
}

function controller(nowRef: { now: number }) {
  return new GlobalAiAdmissionController({
    redis: undefined,
    now: () => nowRef.now,
    tpmPacingEnabled: false,
    tpmPacingBudgetPerMin: 85_000,
    tpmBudgetProbeUpEnabled: true,
  });
}

describe("R22 triggeredAt persistence", () => {
  it("restores original triggeredAt across restart, no 30m probe delay", async () => {
    const t0 = Date.now() - 40 * 60_000;
    const ref = { now: Date.now() };
    const h = harness({
      cap: 2, reason: "rate_limit_429_at_peak_concurrency_3",
      untilMs: ref.now + 3_600_000, failures: 1,
      tpmBudgetPerMin: 57_715, tpmTriggeredAtMs: t0,
      tpmLastAdjustAtMs: t0, tpmAdjustCount: 2, lastRateLimitAtMs: t0,
    });
    const c = controller(ref);
    c.setRedisClient(h.redis as never);
    await c.restoreLearnedCapOnce();
    const snap = c.tpmPacingSnapshot(ref.now);
    expect(snap.learnedTpmTriggeredAt).toBe(new Date(t0).toISOString());
    expect(snap.learnedTpmTriggeredAtRestored).toBe(true);
    // Clean window already elapsed before restart: probes immediately.
    expect(snap.learnedTpmBudgetPerMin).toBe(57_715 + 2_885);
    expect(snap.tpmBudgetAdjustCount).toBe(3);
    expect(snap.tpmBudgetNextProbeAt).not.toBeNull();
    await new Promise((r) => setTimeout(r, 0));
    const persisted = h.getStored();
    expect(persisted.tpmTriggeredAtMs).toBe(t0);
    expect(persisted.tpmAdjustCount).toBe(3);
    expect(h.sets.at(-1)!.ttl).toBeGreaterThanOrEqual(24 * 60 * 60_000);
  });

  it("restores TPM state even when cap already expired", async () => {
    const t0 = Date.now() - 10 * 60_000;
    const ref = { now: Date.now() };
    const h = harness({
      cap: 2, reason: "rate_limit_429_at_peak_concurrency_3",
      untilMs: ref.now - 1_000, failures: 1,
      tpmBudgetPerMin: 57_715, tpmTriggeredAtMs: t0, tpmAdjustCount: 1,
    });
    const c = controller(ref);
    c.setRedisClient(h.redis as never);
    await c.restoreLearnedCapOnce();
    const snap = c.tpmPacingSnapshot(ref.now);
    expect(snap.learnedTpmBudgetPerMin).toBe(57_715);
    expect(snap.learnedTpmTriggeredAt).toBe(new Date(t0).toISOString());
    expect(snap.tpmBudgetNextProbeAt).toBe(new Date(t0 + 30 * 60_000).toISOString());
  });

  it("legacy payload anchors once and upgrade-persists triggeredAt", async () => {
    const ref = { now: Date.now() };
    const h = harness({
      cap: 2, reason: "rate_limit_429_at_peak_concurrency_3",
      untilMs: ref.now + 3_600_000, failures: 1, tpmBudgetPerMin: 57_715,
    });
    const c = controller(ref);
    c.setRedisClient(h.redis as never);
    await c.restoreLearnedCapOnce();
    await new Promise((r) => setTimeout(r, 0));
    expect(h.getStored().tpmTriggeredAtMs).toBe(ref.now);
    // Second restart preserves it instead of re-anchoring.
    ref.now += 5 * 60_000;
    const c2 = controller(ref);
    c2.setRedisClient(h.redis as never);
    await c2.restoreLearnedCapOnce();
    expect(c2.tpmPacingSnapshot(ref.now).learnedTpmTriggeredAt)
      .toBe(new Date(ref.now - 5 * 60_000).toISOString());
  });

  it("rejects future triggeredAt timestamps", async () => {
    const ref = { now: Date.now() };
    const h = harness({
      cap: 2, reason: "rate_limit_429_at_peak_concurrency_3",
      untilMs: ref.now + 3_600_000, failures: 1,
      tpmBudgetPerMin: 57_715, tpmTriggeredAtMs: ref.now + 3_600_000,
    });
    const c = controller(ref);
    c.setRedisClient(h.redis as never);
    await c.restoreLearnedCapOnce();
    expect(c.tpmPacingSnapshot(ref.now).learnedTpmTriggeredAt)
      .toBe(new Date(ref.now).toISOString());
  });
});
