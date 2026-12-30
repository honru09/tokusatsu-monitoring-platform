import { describe, expect, it } from "vitest";
import { GlobalAiAdmissionController } from "./ai-global-admission.js";
import { readAiOpsSwitches } from "./ai-ops-switches.js";

describe("R23 TPM estimate safety factor", () => {
  it("defaults to 1.3 and env rollback to 1 works", () => {
    expect(readAiOpsSwitches({}).tpmEstimateSafetyFactor).toBe(1.3);
    expect(
      readAiOpsSwitches({ AI_TPM_ESTIMATE_SAFETY_FACTOR: "1" })
        .tpmEstimateSafetyFactor,
    ).toBe(1);
    expect(
      readAiOpsSwitches({ AI_TPM_ESTIMATE_SAFETY_FACTOR: "9" })
        .tpmEstimateSafetyFactor,
    ).toBe(1.3);
  });

  it("reserves estimate*factor so settled peak stays under budget", async () => {
    const ref = { now: Date.now() };
    const c = new GlobalAiAdmissionController({
      redis: undefined,
      now: () => ref.now,
      tpmPacingEnabled: true,
      tpmPacingBudgetPerMin: 57_715,
      tpmEstimateSafetyFactor: 1.3,
    });
    const first = await c.tryAcquire({
      priority: "background",
      estimatedTokens: 20_000,
    });
    expect(first.granted).toBe(true);
    // Reservation recorded at 26,000 (20k*1.3), not 20,000.
    expect(c.tpmPacingSnapshot(ref.now).rollingTpm60s).toBe(26_000);
    expect(c.tpmPacingSnapshot(ref.now).tpmEstimateSafetyFactor).toBe(1.3);
    // A second 20k estimate would reserve 52k total, still under budget;
    // a third would exceed and must be paced.
    ref.now += 28_000;
    const second = await c.tryAcquire({
      priority: "background",
      estimatedTokens: 20_000,
    });
    expect(second.granted).toBe(true);
    ref.now += 28_000;
    const third = await c.tryAcquire({
      priority: "background",
      estimatedTokens: 20_000,
    });
    expect(third.granted).toBe(false);
  });
});
