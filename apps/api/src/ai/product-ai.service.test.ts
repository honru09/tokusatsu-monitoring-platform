import { describe, expect, it, vi } from "vitest";
import {
  PRODUCT_AI_OPERATIONS,
  PRODUCT_AI_OPERATION_DEFAULTS,
  PRODUCT_AI_SCOPED_OPERATIONS,
  ProductAiService,
  type ProductAiOperation,
} from "./product-ai.service.js";
import { recordResponseSchema } from "./ai-response-schema.js";

const RESPONSE_SCHEMA = recordResponseSchema(
  "test.product-operation",
  1,
  (value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? { success: true as const, value: value as Record<string, unknown> }
      : { success: false as const, issues: [{ path: "$", code: "type" }] },
);

function serviceFixture() {
  const gateway = {
    executeJson: vi.fn().mockResolvedValue({
      data: { ok: true },
      provider: "megaseek",
      model: "deepseek-v4.1-flash",
    }),
  };
  return {
    gateway,
    service: new ProductAiService(gateway as never),
  };
}

describe("ProductAiService", () => {
  it("opens every ProductAiOperation under MegaSeek primary routing", () => {
    expect(PRODUCT_AI_SCOPED_OPERATIONS).toEqual(PRODUCT_AI_OPERATIONS);
    expect(PRODUCT_AI_SCOPED_OPERATIONS).toEqual(
      expect.arrayContaining([
        "product_identification",
        "image_analysis",
        "price_judgement",
        "procurement_filter",
        "title_parsing",
        "automatic_classification",
        "translation",
      ]),
    );
  });

  it.each(
    PRODUCT_AI_OPERATIONS.map(
      (operation) =>
        [
          operation,
          PRODUCT_AI_OPERATION_DEFAULTS[operation],
        ] as [
          ProductAiOperation,
          (typeof PRODUCT_AI_OPERATION_DEFAULTS)[ProductAiOperation],
        ],
    ),
  )("applies the %s routing defaults", async (operation, defaults) => {
    const { gateway, service } = serviceFixture();

    await service.execute(operation, {
      responseSchema: RESPONSE_SCHEMA,
      messages: [{ role: "user", content: "商品信息" }],
    });

    expect(gateway.executeJson).toHaveBeenCalledWith({
      responseSchema: RESPONSE_SCHEMA,
      messages: [{ role: "user", content: "商品信息" }],
      task: defaults.task,
      maxTokens: defaults.maxTokens,
      cacheTtlMs: defaults.cacheTtlMs,
      dataClass: defaults.dataClass,
      costPolicy: "free_only",
      purpose: operation === "translation" ? "translation" : "product_reading",
    });
  });

  it("forces images without a verified item to sensitive data", async () => {
    const { gateway, service } = serviceFixture();

    await service.execute("image_analysis", {
      responseSchema: RESPONSE_SCHEMA,
      messages: [{ role: "user", content: "识别图片" }],
      imageUrls: ["https://images.example.test/private.jpg"],
      dataClass: "public_market",
    });

    expect(gateway.executeJson).toHaveBeenCalledWith(
      expect.objectContaining({ dataClass: "sensitive_image" }),
    );
  });

  it("does not treat an item id alone as proof that an image is public", async () => {
    const { gateway, service } = serviceFixture();

    await service.execute("image_analysis", {
      responseSchema: RESPONSE_SCHEMA,
      messages: [{ role: "user", content: "识别图片" }],
      imageUrls: ["https://images.example.test/public.jpg"],
      itemId: "item-1",
    });

    expect(gateway.executeJson).toHaveBeenCalledWith(
      expect.objectContaining({ dataClass: "sensitive_image" }),
    );
  });

  it("does not accept an item id and caller classification as proof that an image is public", async () => {
    const { gateway, service } = serviceFixture();

    await service.execute("image_analysis", {
      responseSchema: RESPONSE_SCHEMA,
      messages: [{ role: "user", content: "识别图片" }],
      imageUrls: ["https://images.example.test/public.jpg"],
      itemId: "item-1",
      dataClass: "public_market",
    });

    expect(gateway.executeJson).toHaveBeenCalledWith(
      expect.objectContaining({ dataClass: "sensitive_image" }),
    );
  });

  it("accepts a public classification only after server-side image verification", async () => {
    const { gateway, service } = serviceFixture();

    await service.execute("image_analysis", {
      responseSchema: RESPONSE_SCHEMA,
      messages: [{ role: "user", content: "识别图片" }],
      imageUrls: ["https://images.example.test/public.jpg"],
      itemId: "item-1",
      dataClass: "public_market",
      publicImageUrlsVerified: true,
    });

    expect(gateway.executeJson).toHaveBeenCalledWith(
      expect.objectContaining({
        dataClass: "public_market",
      }),
    );
  });

  it("honors explicit execution policy overrides", async () => {
    const { gateway, service } = serviceFixture();

    await service.execute("title_parsing", {
      responseSchema: RESPONSE_SCHEMA,
      messages: [{ role: "user", content: "解析标题" }],
      maxTokens: 777,
      cacheTtlMs: 123,
      dataClass: "user_private",
      costPolicy: "free_only",
    });

    expect(gateway.executeJson).toHaveBeenCalledWith(
      expect.objectContaining({
        task: "classification",
        maxTokens: 777,
        cacheTtlMs: 123,
        dataClass: "user_private",
        costPolicy: "free_only",
      }),
    );
  });
});
