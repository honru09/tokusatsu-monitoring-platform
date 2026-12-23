import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AI_BULK_TASKS,
  AI_EXTENDED_TASKS,
  AI_MODELS,
  AI_PROVIDER_IDS,
  DEFAULT_AI_PROVIDER,
  MEGASEEK_MODEL,
  ZHIPU_MODEL,
  extendedAiScopesEnabled,
} from "./ai-config.js";

const originalExtendedScopes = process.env.AI_EXTENDED_SCOPES_ENABLED;

beforeEach(() => {
  delete process.env.AI_EXTENDED_SCOPES_ENABLED;
});

afterEach(() => {
  vi.unstubAllEnvs();
  if (originalExtendedScopes == null)
    delete process.env.AI_EXTENDED_SCOPES_ENABLED;
  else process.env.AI_EXTENDED_SCOPES_ENABLED = originalExtendedScopes;
});

describe("AI configuration in ai-config", () => {
  it("sets megaseek deepseek-v4.1-flash (free, text-only) as the default primary provider with zhipu as fallback", () => {
    expect(DEFAULT_AI_PROVIDER).toBe("megaseek");
    expect(AI_PROVIDER_IDS).toEqual(["megaseek", "zhipu"]);
    expect(AI_MODELS).toEqual([
      expect.objectContaining({
        provider: "megaseek",
        id: MEGASEEK_MODEL,
        costTier: "free",
        inputModalities: ["text"],
      }),
      expect.objectContaining({
        provider: "zhipu",
        id: ZHIPU_MODEL,
        costTier: "promotion",
        inputModalities: ["text", "image"],
      }),
    ]);
  });

  it("puts standard analysis, translation, classification and image analysis in the bulk tier", () => {
    for (const task of [
      "bulk_filter",
      "translation",
      "classification",
      "image_analysis",
      "market_analysis",
      "complex_analysis",
      "assistant_chat",
    ] as const)
      expect(AI_BULK_TASKS).toContain(task);
  });

  it("keeps the extended scopes disjoint from the bulk tier", () => {
    const bulk = new Set<string>(AI_BULK_TASKS);
    expect(AI_EXTENDED_TASKS.filter((task) => bulk.has(task))).toEqual([]);
  });

  it("enables extended scopes by default and honors explicit false/0 opt-out", () => {
    expect(process.env.AI_EXTENDED_SCOPES_ENABLED).toBeUndefined();
    expect(extendedAiScopesEnabled()).toBe(true);

    vi.stubEnv("AI_EXTENDED_SCOPES_ENABLED", "false");
    expect(extendedAiScopesEnabled()).toBe(false);

    vi.stubEnv("AI_EXTENDED_SCOPES_ENABLED", "0");
    expect(extendedAiScopesEnabled()).toBe(false);

    vi.stubEnv("AI_EXTENDED_SCOPES_ENABLED", "true");
    expect(extendedAiScopesEnabled()).toBe(true);
  });
});
