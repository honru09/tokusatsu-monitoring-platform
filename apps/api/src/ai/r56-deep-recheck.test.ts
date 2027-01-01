import { describe, expect, it } from "vitest";
import {
  deepRecheckClassificationWhere,
  fillerConfigFromEnv,
  FILLER_FAILURE_CLASSIFIER_TYPES,
} from "./ai-filler.service.js";

describe("R56 deep recheck (long-term first batch)", () => {
  it("defaults OFF with 7d min age; env enables and clamps age", () => {
    const cfg = fillerConfigFromEnv({});
    expect(cfg.deepRecheckEnabled).toBe(false);
    expect(cfg.deepRecheckMinAgeMs).toBe(7 * 24 * 60 * 60 * 1000);
    const on = fillerConfigFromEnv({
      AI_FILLER_DEEP_RECHECK_ENABLED: "true",
      AI_FILLER_DEEP_RECHECK_MIN_AGE_MS: "1000",
    });
    expect(on.deepRecheckEnabled).toBe(true);
    expect(on.deepRecheckMinAgeMs).toBe(24 * 60 * 60 * 1000);
  });

  it("where requires stale latest deep row and no recent failure", () => {
    const cutoff = new Date("2026-12-26T00:00:00Z");
    const cooldown = new Date("2027-01-01T00:00:00Z");
    const where = deepRecheckClassificationWhere(
      cutoff,
      FILLER_FAILURE_CLASSIFIER_TYPES.deep_analysis,
      cooldown,
    ) as {
      AND: Array<Record<string, unknown>>;
      NOT: Record<string, unknown>;
    };
    expect(where.AND).toHaveLength(2);
    expect(JSON.stringify(where.AND[0])).toContain("ai_deep_analysis");
    expect(JSON.stringify(where.AND[0])).toContain('"lt"');
    expect(JSON.stringify(where.AND[1])).toContain('"none"');
    expect(JSON.stringify(where.AND[1])).toContain('"gte"');
    expect(JSON.stringify(where.NOT)).toContain(
      "ai_deep_analysis_attempt_failed",
    );
  });
});
