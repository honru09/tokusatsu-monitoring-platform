import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MEGASEEK_DAILY_GROUP,
  MEGASEEK_DAILY_TOKEN_LIMIT,
  MEGASEEK_MAX_OUTPUT_TOKENS,
  MEGASEEK_MODEL,
} from "./ai-config.js";
import {
  assertAiScope,
  conservativeTextTokenReservation,
  megaseekResourcePolicy,
  normalizeAiRequest,
} from "./megaseek.policy.js";

afterEach(() => vi.unstubAllEnvs());

describe("MegaSeek resource policy", () => {
  it("uses 100M daily UTC token limit with no expiry shutdown", () => {
    const policy = megaseekResourcePolicy();
    expect(policy).toMatchObject({
      provider: "megaseek",
      group: MEGASEEK_DAILY_GROUP,
      tokenLimit: null,
      dailyTokenLimit: MEGASEEK_DAILY_TOKEN_LIMIT,
      expiresAt: null,
      resetBoundary: "utc_midnight",
      model: MEGASEEK_MODEL,
      rpmLimit: 9,
      idleTotalRpmLimit: 9.5,
      backgroundRpmLimit: 7,
      degradedBackgroundRpmLimit: 3,
      maxConcurrency: 3,
      backgroundDegradeThresholdRatio: 0.8,
      backgroundStopThresholdRatio: 0.95,
      maxOutputTokens: MEGASEEK_MAX_OUTPUT_TOKENS,
      maxContextChars: 180_000,
      paidFallback: false,
      backgroundAi: true,
    });
  });

  it("clamps MEGASEEK_DAILY_TOKEN_LIMIT to the 100M ceiling", () => {
    vi.stubEnv("MEGASEEK_DAILY_TOKEN_LIMIT", "999999999999");
    expect(megaseekResourcePolicy().dailyTokenLimit).toBe(
      MEGASEEK_DAILY_TOKEN_LIMIT,
    );

    vi.stubEnv("MEGASEEK_DAILY_TOKEN_LIMIT", "50000000");
    expect(megaseekResourcePolicy().dailyTokenLimit).toBe(50_000_000);
  });

  it("allows all standard and extended scopes by default and gates extended scopes on explicit opt-out", () => {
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
      "seller_analysis",
      "bundle_negotiation",
    ] as const) {
      expect(() => assertAiScope(task)).not.toThrow();
    }

    vi.stubEnv("AI_EXTENDED_SCOPES_ENABLED", "false");
    expect(() => assertAiScope("seller_analysis")).toThrow(/扩展任务范围已关闭/);
    expect(() => assertAiScope("bundle_negotiation")).toThrow(/扩展任务范围已关闭/);
    expect(() => assertAiScope("bulk_filter")).not.toThrow();
    expect(() => assertAiScope("market_analysis")).not.toThrow();
  });

  it("widens maxTokens ceiling to 16,384 and reserves generous floors for reasoning output", () => {
    const smallTranslation = normalizeAiRequest({
      task: "translation",
      maxTokens: 100,
      messages: [{ role: "user", content: "短いタイトル" }],
    });
    expect(smallTranslation.maxTokens).toBe(4_096);

    const largeTranslation = normalizeAiRequest({
      task: "translation",
      maxTokens: 1_000,
      messages: [{ role: "user", content: "x".repeat(2_000) }],
    });
    expect(largeTranslation.maxTokens).toBe(8_192);

    const capped = normalizeAiRequest({
      task: "complex_analysis",
      maxTokens: 99_999,
      messages: [{ role: "user", content: "分析" }],
    });
    expect(capped.maxTokens).toBe(MEGASEEK_MAX_OUTPUT_TOKENS);

    const analysisFloor = normalizeAiRequest({
      task: "market_analysis",
      maxTokens: 500,
      messages: [{ role: "user", content: "市场分析" }],
    });
    expect(analysisFloor.maxTokens).toBe(6_144);

    // Public-market bulk batches may use up to 180,000 chars while chat remains capped at 60,000.
    const largePublicBatch = normalizeAiRequest({
      task: "classification",
      dataClass: "public_market",
      maxTokens: 16_384,
      messages: [{ role: "user", content: "x".repeat(100_000) }],
    });
    expect(largePublicBatch.maxTokens).toBe(16_384);

    expect(() =>
      normalizeAiRequest({
        task: "assistant_chat",
        dataClass: "public_market",
        maxTokens: 4_096,
        messages: [{ role: "user", content: "x".repeat(65_000) }],
      }),
    ).toThrow(/上下文过长/);
  });

  it("redacts secret-like tokens in messages and calculates conservative text reservations", () => {
    const normalized = normalizeAiRequest({
      task: "assistant_chat",
      maxTokens: 4_096,
      messages: [
        {
          role: "user",
          content: "key sk-abcdefghijklmnopqrstuvwxyz1234",
        },
      ],
    });
    expect(normalized.messages[0]?.content).toContain("[已隐藏密钥]");
    expect(normalized.messages[0]?.content).not.toContain("sk-abcdef");

    const messages = [{ content: "hello" }];
    expect(conservativeTextTokenReservation(messages, 4096)).toBe(
      Buffer.byteLength(JSON.stringify(messages), "utf8") + 4096 + 1024,
    );
  });
});
