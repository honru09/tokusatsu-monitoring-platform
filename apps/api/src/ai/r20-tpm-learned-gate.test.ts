import { describe, expect, it } from "vitest";
import { GlobalAiAdmissionController } from "./ai-global-admission.js";
import { redactPublicListingText } from "./ai-filler.service.js";

describe("R20 learned TPM gate + cap restore observability + PII", () => {
  it("learned TPM budget activates pacing snapshot even with env switch off", async () => {
    const now = Date.now();
    const store = new Map<string, string>();
    store.set("k", JSON.stringify({ cap: 2, reason: "rate_limit_429_at_peak_concurrency_3", untilMs: now + 3_600_000, failures: 1, tpmBudgetPerMin: 53_480 }));
    const redis = { eval: async () => store.get("k") ?? null };
    const c = new GlobalAiAdmissionController({ redis: undefined, now: () => now, tpmPacingEnabled: false });
    c.setRedisClient(redis as never);
    await c.restoreLearnedCapOnce();
    const tpm = c.tpmPacingSnapshot(now);
    expect(tpm.enabled).toBe(true);
    expect(tpm.learnedTpmBudgetPerMin).toBe(53_480);
    expect(tpm.learnedTpmTriggeredAt).not.toBeNull();
    const snap = JSON.stringify(c.effectiveLimits("normal", now));
    expect(snap).toContain('"restoredCap":2');
    expect(snap).toContain('"capPersisted":true');
  });
  it("retries cap restore after bootstrap connection failure", async () => {
    const now = Date.now();
    let calls = 0;
    const redis = { eval: async () => { calls++; if (calls === 1) throw new Error("not connected"); return JSON.stringify({ cap: 2, untilMs: now + 3_600_000, failures: 1, tpmBudgetPerMin: 53_480 }); } };
    const c = new GlobalAiAdmissionController({ redis: undefined, now: () => now });
    c.setRedisClient(redis as never);
    await new Promise((r) => setTimeout(r, 10));
    await c.restoreLearnedCapOnce();
    expect(JSON.stringify(c.effectiveLimits("normal", now))).toContain('"restoredCap":2');
  });
  it("redacts remaining phone variants without killing normal numbers", () => {
    for (const v of ["090 1234 5678", "09012345678", "03-1234-5678", "＋８１９０１２３４５６７８"]) {
      expect(redactPublicListingText(`連絡 ${v} まで`)).not.toContain("1234");
    }
    expect(redactPublicListingText("DXベルト 2024年 1234円")).toContain("1234");
  });
});
