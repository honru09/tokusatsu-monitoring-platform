import { describe, expect, it } from "vitest";
import { GlobalAiAdmissionController } from "./ai-global-admission.js";
import { readAiOpsSwitches } from "./ai-ops-switches.js";

// R51 production: conc3@0.90 tolerated ~102m then 429 at peakTPM 83,156;
// full segment ~78.1M/day plus cap-2 hold ~60.5M/day, worse than the
// 429-free 0.85 long window (79.91M/day, R47). Default cap base+0.025.
describe("R51 conc3 step-up cap 0.875", () => {
  it("switch default 0.025, env 0.05 restores 0.90 cap", () => {
    expect(readAiOpsSwitches({}).tpmConc3FactorStepUpCapDelta).toBe(0.025);
    expect(
      readAiOpsSwitches({ AI_TPM_CONC3_FACTOR_STEP_UP_CAP_DELTA: "0.05" })
        .tpmConc3FactorStepUpCapDelta,
    ).toBe(0.05);
  });

  it("factor never exceeds 0.875 however long the clean window", async () => {
    const ref = { now: Date.now() };
    const c = new GlobalAiAdmissionController({
      redis: undefined,
      now: () => ref.now,
      tpmPacingEnabled: true,
      tpmPacingBudgetPerMin: 85_000,
    });
    await c.recordRateLimitBackoff({ cooldownUntilMs: ref.now + 120_000 });
    ref.now += 12 * 60 * 60_000;
    expect(c.effectiveTpmConc3BudgetFactor(ref.now)).toBe(0.875);
    expect(c.tpmPacingSnapshot(ref.now).tpmConc3FactorStepUpCapDelta).toBe(
      0.025,
    );
  });
});
