import { describe, expect, it } from "vitest";
import { GlobalAiAdmissionController } from "./ai-global-admission.js";

function harness(initial: Record<string, unknown>) {
  let stored = JSON.stringify(initial);
  const redis = {
    eval: async (...args: unknown[]) => {
      if (String(args[0]).includes("SET")) {
        stored = String(args[3]);
        return "OK";
      }
      return stored;
    },
  };
  return { redis, getStored: () => JSON.parse(stored) as Record<string, unknown> };
}

function controller(ref: { now: number }, extra: Record<string, unknown> = {}) {
  return new GlobalAiAdmissionController({
    redis: undefined,
    now: () => ref.now,
    tpmPacingEnabled: false,
    tpmPacingBudgetPerMin: 85_000,
    tpmBudgetProbeUpEnabled: true,
    ...extra,
  });
}

describe("R31 legacy far-from-line TPM state repair", () => {
  it("repairs pre-R30 persisted state: budget at line cap, line far below ceiling", async () => {
    const ref = { now: Date.now() };
    const lineAt = ref.now - 53 * 60_000; // 18:34 JST probe, restored 19:27
    const h = harness({
      cap: 2, reason: "probe_429_at_concurrency_3",
      untilMs: ref.now + 82 * 60_000, failures: 2,
      tpmBudgetPerMin: 57_040, tpmTriggeredAtMs: lineAt,
      tpmLastAdjustAtMs: lineAt + 30 * 60_000, tpmAdjustCount: 10,
      lastRateLimitAtMs: lineAt,
      tpmLine429Tpm: 58_205, tpmLine429AtMs: lineAt,
    });
    const c = controller(ref);
    c.setRedisClient(h.redis as never);
    await c.restoreLearnedCapOnce();
    const snap = c.tpmPacingSnapshot(ref.now);
    expect(snap.tpmLegacyLineRepairCount).toBe(1);
    expect(snap.learnedTpmBudgetPerMin).toBeNull();
    expect(snap.budgetPerMin).toBe(85_000);
    expect(snap.tpmLine429Tpm).toBeNull();
    expect(snap.tpmProbeUpLineCapPerMin).toBeNull();
    // Cap itself is a real concurrency signal: untouched.
    expect(
      (c as unknown as { learnedConcurrencyCap: number | null }).learnedConcurrencyCap,
    ).toBe(2);
    await new Promise((r) => setTimeout(r, 0));
    const persisted = h.getStored();
    expect(persisted.tpmBudgetPerMin).toBeNull();
    expect(persisted.tpmLine429Tpm).toBeNull();
    expect(persisted.cap).toBe(2);
  });

  it("keeps near-line learned budget (line >= 85% of ceiling)", async () => {
    const ref = { now: Date.now() };
    const lineAt = ref.now - 10 * 60_000;
    const h = harness({
      cap: 2, reason: "probe_429_at_concurrency_3",
      untilMs: ref.now + 3_600_000, failures: 1,
      tpmBudgetPerMin: 73_000, tpmTriggeredAtMs: lineAt,
      tpmLastAdjustAtMs: lineAt, tpmAdjustCount: 3,
      lastRateLimitAtMs: lineAt,
      tpmLine429Tpm: 74_500, tpmLine429AtMs: lineAt, // 87.6% of 85k
    });
    const c = controller(ref);
    c.setRedisClient(h.redis as never);
    await c.restoreLearnedCapOnce();
    const snap = c.tpmPacingSnapshot(ref.now);
    expect(snap.tpmLegacyLineRepairCount).toBe(0);
    expect(snap.learnedTpmBudgetPerMin).toBe(73_000);
    expect(snap.tpmLine429Tpm).toBe(74_500);
  });

  it("keeps budget not derived from the line (budget above line cap)", async () => {
    const ref = { now: Date.now() };
    const lineAt = ref.now - 10 * 60_000;
    const h = harness({
      cap: 2, reason: "probe_429_at_concurrency_3",
      untilMs: ref.now + 3_600_000, failures: 1,
      tpmBudgetPerMin: 70_000, tpmTriggeredAtMs: lineAt,
      tpmLastAdjustAtMs: lineAt, tpmAdjustCount: 3,
      lastRateLimitAtMs: lineAt,
      tpmLine429Tpm: 58_205, tpmLine429AtMs: lineAt,
    });
    const c = controller(ref);
    c.setRedisClient(h.redis as never);
    await c.restoreLearnedCapOnce();
    const snap = c.tpmPacingSnapshot(ref.now);
    expect(snap.tpmLegacyLineRepairCount).toBe(0);
    expect(snap.learnedTpmBudgetPerMin).toBe(70_000);
  });

  it("rollback env disables repair", async () => {
    const ref = { now: Date.now() };
    const lineAt = ref.now - 53 * 60_000;
    const h = harness({
      cap: 2, reason: "probe_429_at_concurrency_3",
      untilMs: ref.now + 3_600_000, failures: 2,
      tpmBudgetPerMin: 57_040, tpmTriggeredAtMs: lineAt,
      tpmLastAdjustAtMs: lineAt, tpmAdjustCount: 10,
      lastRateLimitAtMs: lineAt,
      tpmLine429Tpm: 58_205, tpmLine429AtMs: lineAt,
    });
    const c = controller(ref, { tpmRelearnAny429Enabled: false });
    c.setRedisClient(h.redis as never);
    await c.restoreLearnedCapOnce();
    const snap = c.tpmPacingSnapshot(ref.now);
    expect(snap.tpmLegacyLineRepairCount).toBe(0);
    // Not repaired; probe-up may still climb (line cap off with relearn off).
    expect(snap.learnedTpmBudgetPerMin).toBeGreaterThanOrEqual(57_040);
    expect(snap.tpmLine429Tpm).toBe(58_205);
  });

  it("keeps fresh near-line learn not yet pinned at line cap", async () => {
    const ref = { now: Date.now() };
    const lineAt = ref.now - 10 * 60_000;
    const h = harness({
      cap: 2, reason: "probe_429_at_concurrency_3",
      untilMs: ref.now + 3_600_000, failures: 1,
      // Learned from rolling 58k vs prior budget 63,630 (near line), no
      // probe-up adjustment since the trigger yet.
      tpmBudgetPerMin: 55_100, tpmTriggeredAtMs: lineAt,
      tpmLastAdjustAtMs: lineAt, tpmAdjustCount: 4,
      lastRateLimitAtMs: lineAt,
      tpmLine429Tpm: 58_000, tpmLine429AtMs: lineAt,
    });
    const c = controller(ref);
    c.setRedisClient(h.redis as never);
    await c.restoreLearnedCapOnce();
    const snap = c.tpmPacingSnapshot(ref.now);
    expect(snap.tpmLegacyLineRepairCount).toBe(0);
    expect(snap.learnedTpmBudgetPerMin).toBe(55_100);
  });
});
