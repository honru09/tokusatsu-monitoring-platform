import { describe, expect, it } from "vitest";
import {
  classifyPlatform,
  classifyPurchaseMember,
  isExplicitCostPlatform,
  isPureCostMembers,
  normalizePurchasePayer,
  summarizeFinanceCosts,
  summarizeFinanceCostsByPayer,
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

  it("classifies luggage shipping and distinguishes explicit cost platforms from goods", () => {
    expect(classifyPlatform("行李托运")).toBe("shipping");
    expect(isExplicitCostPlatform("交通费")).toBe(true);
    expect(isExplicitCostPlatform("邮费")).toBe(true);
    expect(isExplicitCostPlatform("其他成本")).toBe(true);
    expect(isExplicitCostPlatform("Mercari")).toBe(false);
    expect(isExplicitCostPlatform(null)).toBe(false);
    expect(
      isPureCostMembers([
        {
          purchaseAmount: 628,
          item: {
            sourceData: { platform: "交通费" },
            source: { key: "manual_purchase", displayName: "站外购买" },
          },
        },
      ]),
    ).toBe(true);
    expect(
      isPureCostMembers([
        {
          purchaseAmount: 5000,
          item: {
            source: { key: "mercari", displayName: "Mercari" },
          },
        },
      ]),
    ).toBe(false);
  });

  it("normalizes payer values and breaks down costs by wang vs long", () => {
    expect(normalizePurchasePayer("long")).toBe("long");
    expect(normalizePurchasePayer("wang")).toBe("wang");
    expect(normalizePurchasePayer(null)).toBe("wang");
    expect(normalizePurchasePayer("unknown")).toBe("wang");

    const summary = summarizeFinanceCostsByPayer([
      {
        totalPurchaseAmount: 10_000,
        payer: "wang",
        purchases: [
          {
            purchaseAmount: 10_000,
            item: { source: { key: "mercari", displayName: "Mercari" } },
          },
        ],
      },
      {
        totalPurchaseAmount: 14_160,
        payer: "long",
        purchases: [
          {
            purchaseAmount: 14_160,
            item: {
              sourceData: { platform: "邮费" },
              source: { key: "manual_purchase", displayName: "站外购买" },
            },
          },
        ],
      },
    ]);
    expect(summary.wangCostYen).toBe(10_000);
    expect(summary.longCostYen).toBe(14_160);
    expect(summary.wang).toEqual({
      goods: 10_000,
      transport: 0,
      postage: 0,
      other: 0,
      total: 10_000,
    });
    expect(summary.long).toEqual({
      goods: 0,
      transport: 0,
      postage: 14_160,
      other: 0,
      total: 14_160,
    });
  });
});
