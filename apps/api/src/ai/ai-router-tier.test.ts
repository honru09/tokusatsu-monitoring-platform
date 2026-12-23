import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  candidatesForTask,
  routeFor,
  routeForProvider,
  taskTier,
  type AiProvider,
  type AiTask,
} from "./ai-router.js";
import { MEGASEEK_MODEL, ZHIPU_MODEL } from "./ai-config.js";

const TOUCHED_ENV = [
  "AI_EXTENDED_SCOPES_ENABLED",
  "MEGASEEK_API_KEY",
  "ZHIPU_API_KEY",
] as const;
const originalEnv = new Map(
  TOUCHED_ENV.map((name) => [name, process.env[name]]),
);

beforeEach(() => {
  for (const name of TOUCHED_ENV) delete process.env[name];
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const name of TOUCHED_ENV) {
    const original = originalEnv.get(name);
    if (original == null) delete process.env[name];
    else process.env[name] = original;
  }
});

const ALL_TASKS: AiTask[] = [
  "bulk_filter",
  "translation",
  "classification",
  "image_analysis",
  "seller_analysis",
  "bundle_negotiation",
  "complex_analysis",
  "cross_validation",
  "market_analysis",
  "crawler_diagnosis",
  "logistics_analysis",
  "assistant_chat",
];
const MEGASEEK_CANDIDATE = [
  { provider: "megaseek", model: MEGASEEK_MODEL, costTier: "free" },
] as const;
const ZHIPU_CANDIDATE = [
  { provider: "zhipu", model: ZHIPU_MODEL, costTier: "promotion" },
] as const;

describe("task tiers", () => {
  it("classes standard operations as bulk and seller_analysis/bundle_negotiation as high-value", () => {
    for (const task of [
      "bulk_filter",
      "translation",
      "classification",
      "image_analysis",
      "complex_analysis",
      "cross_validation",
      "market_analysis",
      "crawler_diagnosis",
      "logistics_analysis",
      "assistant_chat",
    ] as const)
      expect(taskTier(task)).toBe("bulk");
    for (const task of ["seller_analysis", "bundle_negotiation"] as const)
      expect(taskTier(task)).toBe("high_value");
  });
});

describe("MegaSeek primary routing and Zhipu fallback tiers", () => {
  it("routes all non-vision tasks to MegaSeek by default when extended scopes are enabled", () => {
    for (const task of ALL_TASKS) {
      const expected = task === "image_analysis" ? [] : MEGASEEK_CANDIDATE;
      expect(
        candidatesForTask(task, ["megaseek"], {
          costPolicy: "free_only",
          requiresVision: false,
        }),
      ).toEqual(expected);
      expect(routeFor(task)).toEqual(
        task === "image_analysis" ? [] : [MEGASEEK_MODEL],
      );
    }
  });

  it("excludes extended high-value scopes when AI_EXTENDED_SCOPES_ENABLED is explicitly false", () => {
    vi.stubEnv("AI_EXTENDED_SCOPES_ENABLED", "false");
    for (const task of ["seller_analysis", "bundle_negotiation"] as const) {
      expect(
        candidatesForTask(task, ["megaseek", "zhipu"], {
          costPolicy: "free_first",
          requiresVision: false,
        }),
      ).toEqual([]);
      expect(routeFor(task)).toEqual([]);
    }
    expect(
      candidatesForTask("translation", ["zhipu"], {
        costPolicy: "free_first",
        requiresVision: false,
      }),
    ).toEqual(ZHIPU_CANDIDATE);
  });

  it("ignores unknown legacy provider ids", () => {
    const unknown = "gemini" as unknown as AiProvider;
    for (const task of ALL_TASKS) {
      const expected = task === "image_analysis" ? [] : MEGASEEK_CANDIDATE;
      expect(
        candidatesForTask(task, ["megaseek", unknown], {
          costPolicy: "free_first",
          requiresVision: false,
        }),
      ).toEqual(expected);
    }
    expect(routeForProvider("seller_analysis", unknown)).toEqual([]);
  });
});
