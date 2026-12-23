import { describe, expect, it } from "vitest";
import {
  classifyPlatform,
  classifyPurchaseMember,
  summarizeFinanceCosts,
} from "./ledger-category.js";

describe("API ledger-category classifier parity", () => {
  it("classifies goods, transport, postage, and unknown/other-cost identically to web", () => {
    expect(classifyPlatform("MERCARI")).toBe("goods");
    expect(classifyPlatform("ジモティー")).toBe("goods");
    expect(classifyPlatform("Yahoo!フリマ")).toBe("goods");
    expect(classifyPlatform("交通费")).toBe("transport");
    expect(classifyPlatform("路费")).toBe("transport");
    expect(classifyPlatform("TRANSPORT")).toBe("transport");
    expect(classifyPlatform("邮费")).toBe("shipping");
    expect(classifyPlatform("POSTAGE")).toBe("shipping");
    expect(classifyPlatform("EMS")).toBe("shipping");
    expect(classifyPlatform("其他成本")).toBe("other-cost");
    expect(classifyPlatform("包装费")).toBe("other-cost");
    expect(classifyPlatform("未知渠道XYZ")).toBe("other-cost");
    expect(classifyPlatform("")).toBe("other-cost");
    expect(classifyPlatform(null)).toBe("other-cost");
  });

  it("prefers off-catalog sourceData.platform and bundle platform over manual_purchase", () => {
    expect(
      classifyPurchaseMember({
        purchaseAmount: 628,
        item: {
          sourceData: { platform: "交通费" },
          source: { key: "manual_purchase", displayName: "站外购买" },
        },
      }),
    ).toBe("transport");

    expect(
      classifyPurchaseMember(
        {
          purchaseAmount: 1430,
          item: {
            source: { key: "manual_purchase", displayName: "站外购买" },
          },
        },
        "邮费",
      ),
    ).toBe("shipping");

    expect(
      classifyPurchaseMember({
        purchaseAmount: 1430,
        item: {
          source: { key: "ジモティー", displayName: "邮费" },
        },
      }),
    ).toBe("shipping");
  });

  it("reconciles per-item, mixed, and unallocated bundle_total costs", () => {
    const result = summarizeFinanceCosts([
      {
        totalPurchaseAmount: 10_000,
        purchases: [
          {
            purchaseAmount: 0,
            amountAllocated: false,
            item: { source: { key: "mercari", displayName: "Mercari" } },
          },
          {
            purchaseAmount: 0,
            amountAllocated: false,
            item: { source: { key: "mercari", displayName: "Mercari" } },
          },
        ],
      },
      {
        totalPurchaseAmount: 1_900,
        purchases: [
          {
            purchaseAmount: 620,
            amountAllocated: true,
            item: {
              sourceData: { platform: "交通费" },
              source: { key: "manual_purchase", displayName: "站外购买" },
            },
          },
          {
            purchaseAmount: 1_280,
            amountAllocated: true,
            item: {
              sourceData: { platform: "邮费" },
              source: { key: "manual_purchase", displayName: "站外购买" },
            },
          },
        ],
      },
      {
        totalPurchaseAmount: 500,
        inventoryOrder: { platform: "未知杂项" },
        purchases: [
          {
            purchaseAmount: 500,
            amountAllocated: true,
            item: {
              source: { key: "manual_purchase", displayName: "站外购买" },
            },
          },
        ],
      },
    ]);

    expect(result).toEqual({
      goodsCostYen: 10_000,
      transportCostYen: 620,
      postageCostYen: 1_280,
      otherCostYen: 500,
      totalCostYen: 12_400,
    });
  });
});
