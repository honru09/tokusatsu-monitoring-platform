import { describe, expect, it } from "vitest";
import { GlobalAiAdmissionController } from "./ai-global-admission.js";
import {
  evaluateConcurrencyCapBatchBoost,
  evaluateSustainedThroughputGuard,
  fillerConfigFromEnv,
  sanitizePublicPayloadPii,
} from "./ai-filler.service.js";
import { evaluateExternalEgress } from "./ai-egress-guard.js";

describe("R21 PII whole-payload sweep", () => {
  it("redacts phone hidden in unredacted derived fields, guard passes", () => {
    const payload = {
      groups: [
        {
          groupId: "g1",
          items: [
            {
              id: "item1",
              titleRaw: "DXベルト 2024年",
              platform: "店舗 090-1234-5678",
              manufacturer: "連絡先 08012345678",
              deterministicFacts: { versionLine: "03-1234-5678" },
              priceCurrentJpy: 1234,
              releaseYear: 2024,
            },
          ],
        },
      ],
    };
    const { value, strippedCount } = sanitizePublicPayloadPii(payload);
    expect(strippedCount).toBeGreaterThanOrEqual(3);
    const content = JSON.stringify(value);
    expect(content).not.toContain("1234-5678");
    expect(content).not.toContain("08012345678");
    expect(content).toContain("2024");
    const egress = evaluateExternalEgress({
      provider: "megaseek",
      task: "cross_validation",
      dataClass: "public_market",
      messages: [{ role: "user", content }],
    });
    expect(egress.allowed).toBe(true);
  });
});

describe("R21 TPM budget learning curve", () => {
  async function controllerWithLearned(nowRef: { now: number }, probeUp = true) {
    const store = new Map<string, string>();
    store.set(
      "k",
      JSON.stringify({
        cap: 2,
        reason: "rate_limit_429_at_peak_concurrency_3",
        untilMs: nowRef.now + 3_600_000,
        failures: 1,
        tpmBudgetPerMin: 57_715,
      }),
    );
    const redis = {
      eval: async (...args: unknown[]) => {
        if (String(args[0]).includes("SET")) return "OK";
        return store.get("k") ?? null;
      },
    };
    const c = new GlobalAiAdmissionController({
      redis: undefined,
      now: () => nowRef.now,
      tpmPacingEnabled: false,
      tpmPacingBudgetPerMin: 85_000,
      tpmBudgetProbeUpEnabled: probeUp,
    });
    c.setRedisClient(redis as never);
    await c.restoreLearnedCapOnce();
    return c;
  }

  it("probes up +5% after a clean window, caps at env ceiling", async () => {
    const ref = { now: Date.now() };
    const c = await controllerWithLearned(ref);
    // Not yet: anchor is restore time.
    expect(c.tpmPacingSnapshot(ref.now).learnedTpmBudgetPerMin).toBe(57_715);
    ref.now += 31 * 60_000;
    const snap = c.tpmPacingSnapshot(ref.now);
    expect(snap.learnedTpmBudgetPerMin).toBe(57_715 + 2_885);
    expect(snap.tpmBudgetAdjustCount).toBe(1);
    expect(snap.tpmBudgetProbeState).toBe("probing_up");
    expect(snap.tpmBudgetCeilingPerMin).toBe(85_000);
    // No second probe inside the next clean window.
    expect(c.tpmPacingSnapshot(ref.now + 60_000).learnedTpmBudgetPerMin).toBe(
      57_715 + 2_885,
    );
  });

  it("env rollback disables probe-up", async () => {
    const ref = { now: Date.now() };
    const c = await controllerWithLearned(ref, false);
    ref.now += 60 * 60_000;
    expect(c.tpmPacingSnapshot(ref.now).learnedTpmBudgetPerMin).toBe(57_715);
  });
});

describe("R21 tier2/guard attainability", () => {
  it("tier2 reachable at 20 requests/15m with strong safety evidence", () => {
    const cfg = fillerConfigFromEnv({});
    const d = evaluateConcurrencyCapBatchBoost({
      cfg,
      effectiveBgConcurrency: 2,
      learnedConcurrencyCap: 2,
      quotaState: "normal",
      cooldownActive: false,
      splitRate15m: 0.02,
      requests15m: 20,
      successRate: 0.9995,
      attemptsToday: 500,
      upstreamP95Ms: 70_000,
      latencySamples15m: 20,
    });
    expect(d.boostTier).toBe(2);
    expect(d.tier2BlockedReason).toBeNull();
  });

  it("sustained guard boosts with one recent 429, blocks at two", () => {
    const tBase = Date.now();
    const base = {
      enabled: true,
      quotaState: "normal" as const,
      windowActualSeconds: 3_600,
      ratePerDay: 42_000_000,
      utilRatio60m: 0.6,
      avgTokPerReq60m: 11_800,
      splitRate60m: 0.02,
      successRate: 0.9995,
      hasPendingWork: true,
      minRatePerDay: 55_000_000,
      minUtilRatio: 0.78,
      minTokPerReq: 13_000,
      degradeDurationMs: 1_800_000,
    };
    const one = evaluateSustainedThroughputGuard({
      ...base,
      nowMs: tBase + 1_860_000,
      sustainedBelowSinceMs: tBase,
      recent429Count: 1,
    });
    expect(one.decision.boostActive).toBe(true);
    const two = evaluateSustainedThroughputGuard({
      ...base,
      nowMs: tBase + 1_860_000,
      sustainedBelowSinceMs: tBase,
      recent429Count: 2,
    });
    expect(two.decision.boostActive).toBe(false);
    expect(two.decision.blockedReason).toBe("recent_429_active");
  });
});
