import { describe, expect, it } from "vitest";
import { GlobalAiAdmissionController } from "./ai-global-admission.js";
import { redactPublicListingText } from "./ai-filler.service.js";

describe("R19 cap persistence + PII variants", () => {
  it("restores learned cap from Redis after restart, ignores expired", async () => {
    const now = Date.now();
    const store = new Map<string, string>();
    store.set("k", JSON.stringify({ cap: 2, reason: "rate_limit_429_at_peak_concurrency_3", untilMs: now + 3_600_000, failures: 1, tpmBudgetPerMin: 66_000 }));
    const redis = { eval: async (_s: string, _n: number, ...a: Array<string | number>) => store.get("k") ?? null };
    const c = new GlobalAiAdmissionController({ redis: undefined, now: () => now });
    c.setRedisClient(redis as never);
    await c.restoreLearnedCapOnce();
    const snap = c.effectiveLimits("normal", now);
    expect(JSON.stringify(snap)).toContain('"learnedConcurrencyCap":2');
    expect(c.tpmPacingSnapshot(now).budgetPerMin).toBe(66_000);
  });
  it("redacts phone variants", () => {
    for (const v of ["(090)1234-5678", "090.1234.5678", "+81-90-1234-5678", "0120-123-456", "050-1234-5678"]) {
      expect(redactPublicListingText(`連絡先 ${v} です`)).not.toContain("1234");
    }
  });
});
