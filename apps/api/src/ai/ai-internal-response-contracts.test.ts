import { BadRequestException } from "@nestjs/common";
import { describe, expect, it } from "vitest";
import {
  MARKET_CONTENT_BRIEF_SCHEMA,
  batchDuplicateDetectionSchema,
  batchItemEnrichmentSchema,
  internalGatewayResponseSchema,
  internalProductResponseSchema,
} from "./ai-internal-response-contracts.js";

describe("internal AI response contract registry", () => {
  function expectBadRequest(action: () => unknown) {
    try {
      action();
      throw new Error("Expected request validation to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(BadRequestException);
      expect((error as BadRequestException).getStatus()).toBe(400);
    }
  }

  it("fails closed for an unknown contract identifier", () => {
    expect(() =>
      internalProductResponseSchema("title_parsing", "client.owned-schema", 1),
    ).toThrow("Unknown response schema id or version");
  });

  it("fails closed when a valid contract is paired with the wrong route", () => {
    expect(() =>
      internalGatewayResponseSchema(
        "crawler_diagnosis",
        "internal.market-intel-translation",
        1,
      ),
    ).toThrow("Response schema is not allowed for task");
    expect(() =>
      internalProductResponseSchema(
        "automatic_classification",
        "internal.china-search-keywords",
        1,
      ),
    ).toThrow("Response schema is not allowed for operation");
  });

  it("requires every expected China candidate exactly once", () => {
    const schema = internalProductResponseSchema(
      "product_identification",
      "internal.china-candidate-decisions",
      1,
      ["listing-a", "listing-b"],
    );
    const decision = (sourceListingId: string) => ({
      sourceListingId,
      sameProduct: true,
      confidence: 0.9,
      accessoryOnly: false,
      damaged: false,
      quantityConflict: false,
      modelConflict: false,
      versionConflict: false,
      scaleConflict: false,
      conditionConflict: false,
      evidence: ["型号一致"],
    });

    expect(
      schema.validate({
        decisions: [decision("listing-a"), decision("listing-b")],
        score: 100,
      }),
    ).toEqual({
      success: true,
      value: {
        decisions: [decision("listing-a"), decision("listing-b")],
      },
    });
    expect(
      schema.validate({ decisions: [decision("listing-a")] }),
    ).toMatchObject({ success: false });
    expect(
      schema.validate({
        decisions: [decision("listing-a"), decision("invented")],
      }),
    ).toMatchObject({ success: false });
  });

  it("requires server-owned context for dynamic contracts", () => {
    expectBadRequest(() =>
      internalProductResponseSchema(
        "image_analysis",
        "internal.china-candidate-decisions",
        1,
        [],
      ),
    );
  });

  it("rejects expected IDs for contracts that do not use them", () => {
    expectBadRequest(() =>
      internalProductResponseSchema(
        "title_parsing",
        "internal.china-search-keywords",
        1,
        ["listing-1"],
      ),
    );
  });

  it("turns malformed runtime operation and context values into HTTP 400", () => {
    for (const operation of ["unknown_operation", "toString"])
      expectBadRequest(() =>
        internalProductResponseSchema(
          operation as never,
          "internal.china-search-keywords",
          1,
        ),
      );
    expectBadRequest(() =>
      internalProductResponseSchema(
        "product_identification",
        "internal.china-candidate-decisions",
        1,
        [42] as never,
      ),
    );
  });

  it("salvages batchItemEnrichmentSchema per item: downgrades invalid enums to unknown, missing texts to null, defaults confidence, and drops only bad itemId or missing titleZh", () => {
    const schema = batchItemEnrichmentSchema(["item-1", "item-2", "item-3"]);
    const result = schema.validate({
      items: [
        {
          itemId: "item-1",
          titleZh: "假面骑士零一 DX 驱动器",
          categoryIp: "INVALID_IP",
          categoryToyType: "not_a_type",
          manufacturer: "Bandai-Invalid",
          conditionGrade: "super_mint",
          quantityEst: "not-a-number",
          // optional & deep analysis text fields omitted, confidence omitted
        },
        {
          itemId: "item-2",
          titleZh: "   ", // empty titleZh -> dropped individually
          categoryIp: "kamen_rider",
        },
        {
          itemId: "unexpected-id",
          titleZh: "外来ID应被丢弃",
        },
        {
          itemId: "item-1", // duplicate -> ignored
          titleZh: "重复项应被忽略",
        },
        {
          itemId: "item-3",
          titleZh: "奥特曼迪迦神光棒",
          descriptionZh: "  成色不错  ",
          categoryIp: "ULTRAMAN",
          categoryToyType: "henshin_item",
          manufacturer: "bandai",
          conditionGrade: "used",
          quantityEst: 2,
          sellingPointsZh: "含原盒",
          confidence: 1.5, // clamped to 1
        },
      ],
    });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.items).toEqual([
      {
        itemId: "item-1",
        titleZh: "假面骑士零一 DX 驱动器",
        descriptionZh: null,
        conditionZh: null,
        shippingZh: null,
        normalizedTitle: null,
        categoryIp: "unknown",
        categoryToyType: "unknown",
        manufacturer: "unknown",
        conditionGrade: "unknown",
        quantityEst: null,
        sellingPointsZh: null,
        jianlouRationaleZh: null,
        priceComparisonZh: null,
        conditionSummaryZh: null,
        confidence: 0.5,
      },
      {
        itemId: "item-3",
        titleZh: "奥特曼迪迦神光棒",
        descriptionZh: "成色不错",
        conditionZh: null,
        shippingZh: null,
        normalizedTitle: null,
        categoryIp: "ultraman",
        categoryToyType: "henshin_item",
        manufacturer: "bandai",
        conditionGrade: "used",
        quantityEst: 2,
        sellingPointsZh: "含原盒",
        jianlouRationaleZh: null,
        priceComparisonZh: null,
        conditionSummaryZh: null,
        confidence: 1,
      },
    ]);

    // All items dropped -> fails so caller can handle leaf/split failure
    expect(
      schema.validate({
        items: [
          { itemId: "item-1", titleZh: "" },
          { itemId: "unknown-id", titleZh: "无效ID" },
        ],
      }),
    ).toMatchObject({ success: false });
  });

  it("salvages MARKET_CONTENT_BRIEF_SCHEMA core fields and tolerates missing/duplicate optional arrays", () => {
    const salvaged = MARKET_CONTENT_BRIEF_SCHEMA.validate({
      kind: "invalid_kind",
      titleZh: "假面骑士每日价格指南",
      summaryZh: "样本集中在 ¥3,000-¥6,000。",
      priceGuide: [
        { subCategoryZh: "DX 变身腰带", priceBandJpy: "¥3,000-¥5,000" },
        { notValid: true },
      ],
      weeklyHighlightsZh: ["热销稳定", "热销稳定", ""],
      risksZh: null,
      suggestedKeywords: ["仮面ライダー", "仮面ライダー", "DX"],
    });

    expect(salvaged.success).toBe(true);
    if (!salvaged.success) return;
    expect(salvaged.value).toEqual({
      kind: "price_guide",
      segmentKey: "unknown",
      titleZh: "假面骑士每日价格指南",
      summaryZh: "样本集中在 ¥3,000-¥6,000。",
      priceGuide: [
        {
          subCategoryZh: "DX 变身腰带",
          priceBandJpy: "¥3,000-¥5,000",
          jianlouThresholdJpy: "待补充",
          notesZh: "",
        },
      ],
      weeklyHighlightsZh: ["热销稳定"],
      risksZh: [],
      suggestedKeywords: ["仮面ライダー", "DX"],
      confidence: 0.5,
    });

    // Missing core titleZh or summaryZh still fails
    expect(
      MARKET_CONTENT_BRIEF_SCHEMA.validate({ titleZh: "只有标题" }),
    ).toMatchObject({ success: false });

    // Wrapped brief / title+summary fallback is salvaged cleanly
    const wrapped = MARKET_CONTENT_BRIEF_SCHEMA.validate({
      brief: {
        title: "奥特曼周报",
        summary: "本周样本价格平稳。",
      },
    });
    expect(wrapped.success).toBe(true);
    if (wrapped.success) {
      expect(wrapped.value.titleZh).toBe("奥特曼周报");
      expect(wrapped.value.summaryZh).toBe("本周样本价格平稳。");
    }
  });

  it("R4: salvages batchDuplicateDetectionSchema per group without failing the whole batch", () => {
    const schema = batchDuplicateDetectionSchema(["dup-1", "dup-2"]);
    const result = schema.validate({
      groups: [
        {
          groupId: "dup-1",
          sameProduct: true,
          canonicalItemId: "item-a",
          duplicateItemIds: ["item-b", "item-b", ""],
          // confidence, canonicalTitleZh, reasonZh omitted -> salvaged
        },
        {
          groupId: "dup-2",
          sameProduct: "not-a-boolean", // bad row -> dropped individually
        },
        {
          groupId: "unexpected-group",
          sameProduct: false,
        },
      ],
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.groups).toEqual([
      {
        groupId: "dup-1",
        sameProduct: true,
        confidence: 0.5,
        canonicalTitleZh: "",
        canonicalItemId: "item-a",
        duplicateItemIds: ["item-b"],
        reasonZh: "",
      },
    ]);

    expect(schema.validate({ groups: [] })).toMatchObject({ success: false });
  });
});
