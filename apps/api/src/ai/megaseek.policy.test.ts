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
  estimateBatchOutputBudget,
  megaseekBatchPolicy,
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
      backgroundRpmLimit: 8,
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

    // R9: AI_BACKGROUND_RPM_LIMIT defaults to 8, rolls back cleanly to 7, and never exceeds total-1 (8)
    vi.stubEnv("AI_BACKGROUND_RPM_LIMIT", "7");
    expect(megaseekResourcePolicy().backgroundRpmLimit).toBe(7);
    vi.stubEnv("AI_BACKGROUND_RPM_LIMIT", "12");
    expect(megaseekResourcePolicy().backgroundRpmLimit).toBe(8);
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

  it("exposes K08 unified batch policy and bounded output token budgets", () => {
    const batchPolicy = megaseekBatchPolicy({
      TITLE_TRANSLATION_REALTIME_BATCH_SIZE: "3",
      TITLE_TRANSLATION_BACKLOG_BATCH_SIZE: "30",
      DETAIL_TRANSLATION_BACKLOG_BATCH_SIZE: "8",
    });
    expect(batchPolicy.config.titleRealtimeBatchSize).toBe(3);
    expect(batchPolicy.config.titleBacklogBatchSize).toBe(30);
    expect(batchPolicy.config.detailBacklogBatchSize).toBe(8);
    expect(batchPolicy.tiers.title.realtimeTiers).toEqual([1, 3, 8]);
    expect(batchPolicy.tiers.title.backlogTiers).toEqual([15, 30, 50]);

    const smallBudget = estimateBatchOutputBudget({
      task: "title",
      itemCount: 3,
      totalInputChars: 120,
    });
    const highRiskBudget = estimateBatchOutputBudget({
      task: "detail",
      itemCount: 8,
      totalInputChars: 14_000,
      riskTier: "high",
    });
    expect(smallBudget).toBeGreaterThanOrEqual(4_096);
    expect(highRiskBudget).toBeLessThanOrEqual(MEGASEEK_MAX_OUTPUT_TOKENS);
    expect(highRiskBudget).toBeGreaterThan(smallBudget);

    // R11: sizeBucket- and memberCount-aware budgets prevent reasoning truncation on long/dup batches
    const longEnrichmentBudget = estimateBatchOutputBudget({
      task: "enrichment",
      itemCount: 8,
      totalInputChars: 9_000,
      sizeBucket: "long",
    });
    expect(longEnrichmentBudget).toBe(MEGASEEK_MAX_OUTPUT_TOKENS);

    const short20Budget = estimateBatchOutputBudget({
      task: "enrichment",
      itemCount: 20,
      totalInputChars: 10_000,
      sizeBucket: "short",
    });
    expect(short20Budget).toBe(MEGASEEK_MAX_OUTPUT_TOKENS);

    const dup64Budget = estimateBatchOutputBudget({
      task: "duplicate",
      itemCount: 8,
      memberCount: 64,
      totalInputChars: 11_000,
    });
    expect(dup64Budget).toBe(MEGASEEK_MAX_OUTPUT_TOKENS);

    // R12: deep_analysis receives higher per-item output headroom than backfill
    const backfillShort6 = estimateBatchOutputBudget({
      task: "enrichment",
      mode: "backfill",
      itemCount: 6,
      totalInputChars: 4_000,
      sizeBucket: "short",
    });
    const deepShort6 = estimateBatchOutputBudget({
      task: "enrichment",
      mode: "deep_analysis",
      itemCount: 6,
      totalInputChars: 4_000,
      sizeBucket: "short",
    });
    expect(deepShort6).toBeGreaterThan(backfillShort6);
    expect(
      estimateBatchOutputBudget({
        task: "enrichment",
        mode: "deep_analysis",
        itemCount: 12,
        totalInputChars: 10_000,
        sizeBucket: "short",
      }),
    ).toBe(MEGASEEK_MAX_OUTPUT_TOKENS);
  });
});
