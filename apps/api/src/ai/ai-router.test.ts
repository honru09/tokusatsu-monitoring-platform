import { afterEach, describe, expect, it } from "vitest";
import {
  AI_MODEL_ALLOWLIST,
  AI_PROVIDER_IDS,
  PROVIDER_MODEL_ALLOWLIST,
  candidatesForTask,
  modelAcceptsImages,
  modelDefinition,
  modelStateKey,
  providerOrder,
  routeFor,
  routeForProvider,
  type AiProvider,
} from "./ai-router.js";
import { MEGASEEK_MODEL, ZHIPU_MODEL } from "./ai-config.js";

const managedEnvironment = [
  "AI_PROVIDER_ORDER",
  "AI_PROVIDER_ORDER_ASSISTANT_CHAT",
  "AI_ROUTE_ASSISTANT_CHAT",
  "AI_ROUTE_OPENROUTER_ASSISTANT_CHAT",
  "AI_ROUTE_NVIDIA_ASSISTANT_CHAT",
  "AI_ROUTE_OVO_ASSISTANT_CHAT",
  "AI_ALLOW_PAID_MODELS",
  "AI_PAID_PROVIDER_ALLOWLIST",
  "GEMINI_MODEL",
  "AI_EXTENDED_SCOPES_ENABLED",
  "AI_PREMIUM_PROVIDER_ID",
] as const;

const originalEnvironment = new Map(
  managedEnvironment.map((name) => [name, process.env[name]]),
);

afterEach(() => {
  for (const name of managedEnvironment) {
    const original = originalEnvironment.get(name);
    if (original == null) delete process.env[name];
    else process.env[name] = original;
  }
});

describe("assistant AI route", () => {
  it("resolves MegaSeek first with Zhipu fallback by default", () => {
    delete process.env.AI_PROVIDER_ORDER;
    delete process.env.AI_PROVIDER_ORDER_ASSISTANT_CHAT;
    expect(AI_PROVIDER_IDS).toEqual(["megaseek", "zhipu"]);
    expect(providerOrder()).toEqual(["megaseek", "zhipu"]);
    expect(providerOrder("assistant_chat")).toEqual(["megaseek", "zhipu"]);
  });

  it("allows switching provider order via AI_PROVIDER_ORDER and ignores legacy provider ids", () => {
    process.env.AI_PROVIDER_ORDER = "zhipu,megaseek";
    expect(providerOrder()).toEqual(["zhipu", "megaseek"]);

    process.env.AI_PROVIDER_ORDER = "bai|invalid|openrouter|bai";
    process.env.AI_PROVIDER_ORDER_ASSISTANT_CHAT =
      "openrouter|siliconflow|groq";

    expect(providerOrder()).toEqual(["megaseek", "zhipu"]);
    expect(providerOrder("assistant_chat")).toEqual(["megaseek", "zhipu"]);
  });

  it("routes text tasks to MegaSeek by default and keeps image_analysis off text-only MegaSeek", () => {
    delete process.env.AI_EXTENDED_SCOPES_ENABLED;
    for (const task of [
      "bulk_filter",
      "translation",
      "classification",
      "complex_analysis",
      "cross_validation",
      "market_analysis",
      "crawler_diagnosis",
      "logistics_analysis",
      "assistant_chat",
      "seller_analysis",
      "bundle_negotiation",
    ] as const) {
      expect(routeFor(task)).toEqual([MEGASEEK_MODEL]);
      expect(routeForProvider(task, "megaseek")).toEqual([MEGASEEK_MODEL]);
      expect(routeForProvider(task, "zhipu")).toEqual([ZHIPU_MODEL]);
    }
    expect(routeFor("image_analysis")).toEqual([]);
    expect(routeForProvider("image_analysis", "megaseek")).toEqual([]);
    expect(routeForProvider("image_analysis", "zhipu")).toEqual([ZHIPU_MODEL]);
  });

  it("routes no task to an unknown provider id", () => {
    for (const provider of [
      "litellm",
      "bai",
      "gemini",
      "ovo",
    ] as unknown as AiProvider[]) {
      expect(routeForProvider("assistant_chat", provider)).toEqual([]);
      expect(routeForProvider("translation", provider)).toEqual([]);
      expect(routeForProvider("image_analysis", provider)).toEqual([]);
    }
  });

  it("routes extended scopes by default and disables them when AI_EXTENDED_SCOPES_ENABLED=false", () => {
    delete process.env.AI_EXTENDED_SCOPES_ENABLED;
    expect(routeFor("seller_analysis")).toEqual([MEGASEEK_MODEL]);
    expect(routeFor("bundle_negotiation")).toEqual([MEGASEEK_MODEL]);

    process.env.AI_EXTENDED_SCOPES_ENABLED = "false";
    expect(routeFor("seller_analysis")).toEqual([]);
    expect(routeFor("bundle_negotiation")).toEqual([]);
    expect(
      candidatesForTask("seller_analysis", ["megaseek", "zhipu"], {
        costPolicy: "free_only",
        requiresVision: false,
      }),
    ).toEqual([]);
  });

  it("keeps allowlists aligned with MegaSeek and Zhipu models", () => {
    expect(AI_MODEL_ALLOWLIST).toEqual(new Set([MEGASEEK_MODEL, ZHIPU_MODEL]));
    expect(PROVIDER_MODEL_ALLOWLIST.megaseek).toEqual(
      new Set([MEGASEEK_MODEL]),
    );
    expect(PROVIDER_MODEL_ALLOWLIST.zhipu).toEqual(new Set([ZHIPU_MODEL]));
    expect(Object.keys(PROVIDER_MODEL_ALLOWLIST)).toEqual([
      "megaseek",
      "zhipu",
    ]);
  });

  it("describes MegaSeek (text-only, free) and Zhipu (text+image, promotion) in the catalog", () => {
    expect(modelDefinition("megaseek", MEGASEEK_MODEL)).toMatchObject({
      provider: "megaseek",
      id: MEGASEEK_MODEL,
      costTier: "free",
      inputModalities: ["text"],
    });
    expect(modelAcceptsImages("megaseek", MEGASEEK_MODEL)).toBe(false);

    expect(modelDefinition("zhipu", ZHIPU_MODEL)).toMatchObject({
      provider: "zhipu",
      id: ZHIPU_MODEL,
      costTier: "promotion",
      inputModalities: ["text", "image"],
    });
    expect(modelAcceptsImages("zhipu", ZHIPU_MODEL)).toBe(true);
    expect(modelDefinition("megaseek", "unlisted-model")).toBeUndefined();
  });

  it("orders MegaSeek ahead of Zhipu for text tasks and skips MegaSeek when requiresVision is true", () => {
    expect(
      candidatesForTask("assistant_chat", ["megaseek", "zhipu"], {
        costPolicy: "free_only",
        requiresVision: false,
      }),
    ).toEqual([
      { provider: "megaseek", model: MEGASEEK_MODEL, costTier: "free" },
      { provider: "zhipu", model: ZHIPU_MODEL, costTier: "promotion" },
    ]);

    expect(
      candidatesForTask("complex_analysis", ["megaseek", "zhipu"], {
        costPolicy: "free_only",
        requiresVision: true,
      }),
    ).toEqual([
      { provider: "zhipu", model: ZHIPU_MODEL, costTier: "promotion" },
    ]);

    expect(
      candidatesForTask("image_analysis", ["megaseek"], {
        costPolicy: "free_only",
        requiresVision: true,
      }),
    ).toEqual([]);
  });

  it("offers no candidate when no active provider is listed", () => {
    expect(
      candidatesForTask(
        "assistant_chat",
        ["gemini", "ovo"] as unknown as AiProvider[],
        {
          costPolicy: "paid_allowed",
          requiresVision: false,
        },
      ),
    ).toEqual([]);
  });

  it("uses provider-qualified model state keys", () => {
    expect(modelStateKey("megaseek", MEGASEEK_MODEL)).toBe(
      `megaseek:${MEGASEEK_MODEL}`,
    );
    expect(modelStateKey("zhipu", ZHIPU_MODEL)).toBe(`zhipu:${ZHIPU_MODEL}`);
  });
});
