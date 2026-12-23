import { describe, expect, it, vi } from "vitest";
import { FinanceService } from "./finance.service.js";

type MemberRow = {
  purchaseAmount: number;
  amountAllocated?: boolean;
  item: {
    sourceData?: unknown;
    source: { key: string; displayName: string };
  };
};

type BundleRow = {
  totalPurchaseAmount: number;
  payer?: string | null;
  archivedAt: Date | null;
  inventoryOrder?: { platform?: string | null } | null;
  purchases: MemberRow[];
};

function member(
  purchaseAmount: number,
  key: string,
  displayName: string,
  extra?: { amountAllocated?: boolean; sourceData?: unknown },
): MemberRow {
  return {
    purchaseAmount,
    amountAllocated: extra?.amountAllocated ?? true,
    item: {
      sourceData: extra?.sourceData ?? null,
      source: { key, displayName },
    },
  };
}

function harness({
  bundles = [] as BundleRow[],
  salePrice = null as number | null,
} = {}) {
  const prisma = {
    purchaseBundle: {
      findMany: vi.fn((args: { where?: { archivedAt?: Date | null } }) => {
        const rows = bundles.filter((bundle) => {
          if (!args.where) return true;
          if (args.where.archivedAt === null) return bundle.archivedAt === null;
          return true;
        });
        return Promise.resolve(rows);
      }),
    },
    salesRecord: {
      aggregate: vi.fn().mockResolvedValue({
        _sum: { salePrice },
      }),
    },
  };
  return { service: new FinanceService(prisma as never), prisma };
}

function unarchived(
  totalPurchaseAmount: number,
  purchases: MemberRow[] = [member(totalPurchaseAmount, "mercari", "Mercari")],
  inventoryOrderPlatform?: string | null,
  payer?: string | null,
): BundleRow {
  return {
    totalPurchaseAmount,
    ...(payer !== undefined ? { payer } : {}),
    archivedAt: null,
    inventoryOrder:
      inventoryOrderPlatform !== undefined
        ? { platform: inventoryOrderPlatform }
        : null,
    purchases,
  };
}

function archived(
  totalPurchaseAmount: number,
  purchases: MemberRow[] = [member(totalPurchaseAmount, "mercari", "Mercari")],
): BundleRow {
  return {
    totalPurchaseAmount,
    archivedAt: new Date("2026-10-20T00:00:00Z"),
    inventoryOrder: null,
    purchases,
  };
}

describe("FinanceService.summary", () => {
  it("maps unarchived bundles to 4-category cost breakdown, totalCostYen, income, and netProfitYen", async () => {
    const { service, prisma } = harness({
      bundles: [
        unarchived(120_000, [member(120_000, "mercari", "Mercari")]),
      ],
      salePrice: 150_000,
    });

    const result = await service.summary();

    expect(prisma.purchaseBundle.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { archivedAt: null },
      }),
    );
    expect(prisma.salesRecord.aggregate).toHaveBeenCalledWith({
      _sum: { salePrice: true },
    });
    expect(result.totalCostYen).toBe(120_000);
    expect(result.goodsCostYen).toBe(120_000);
    expect(result.transportCostYen).toBe(0);
    expect(result.postageCostYen).toBe(0);
    expect(result.otherCostYen).toBe(0);
    expect(result.wangCostYen).toBe(120_000);
    expect(result.longCostYen).toBe(0);
    expect(result.wang).toEqual({
      goods: 120_000,
      transport: 0,
      postage: 0,
      other: 0,
      total: 120_000,
    });
    expect(result.long).toEqual({
      goods: 0,
      transport: 0,
      postage: 0,
      other: 0,
      total: 0,
    });
    expect(result.totalIncomeYen).toBe(150_000);
    expect(result.netProfitYen).toBe(30_000);
    expect(typeof result.serverTime).toBe("string");
    expect(Number.isNaN(Date.parse(result.serverTime))).toBe(false);
  });

  it("splits goods, transport, postage, and unknown/other costs using member platform rules", async () => {
    const { service } = harness({
      bundles: [
        // Unallocated bundle_total of two Mercari items -> all goods
        unarchived(15_000, [
          member(0, "mercari", "Mercari", { amountAllocated: false }),
          member(0, "mercari", "Mercari", { amountAllocated: false }),
        ]),
        // Mixed bundle: Jimoty goods + off-catalog transport via sourceData.platform
        unarchived(5_628, [
          member(5_000, "jimoty", "ジモティー"),
          member(628, "manual_purchase", "站外购买", {
            sourceData: { platform: "交通费" },
          }),
        ]),
        // Postage registered via inventoryOrder.platform fallback
        unarchived(
          1_430,
          [member(1_430, "manual_purchase", "站外购买")],
          "邮费",
        ),
        // Unknown platform -> otherCostYen
        unarchived(942, [member(942, "mystery_vendor", "未知平台")]),
      ],
      salePrice: 30_000,
    });

    const result = await service.summary();

    expect(result.goodsCostYen).toBe(20_000);
    expect(result.transportCostYen).toBe(628);
    expect(result.postageCostYen).toBe(1_430);
    expect(result.otherCostYen).toBe(942);
    expect(result.totalCostYen).toBe(23_000);
    expect(
      result.goodsCostYen +
        result.transportCostYen +
        result.postageCostYen +
        result.otherCostYen,
    ).toBe(result.totalCostYen);
    expect(result.netProfitYen).toBe(7_000);
  });

  it("treats empty results as 0 across all fields", async () => {
    const { service } = harness();

    const result = await service.summary();

    expect(result.totalCostYen).toBe(0);
    expect(result.goodsCostYen).toBe(0);
    expect(result.transportCostYen).toBe(0);
    expect(result.postageCostYen).toBe(0);
    expect(result.otherCostYen).toBe(0);
    expect(result.totalIncomeYen).toBe(0);
    expect(result.netProfitYen).toBe(0);
  });

  it("allows net profit to go negative when costs exceed income", async () => {
    const { service } = harness({
      bundles: [unarchived(80_000)],
      salePrice: 25_000,
    });

    const result = await service.summary();

    expect(result.netProfitYen).toBe(-55_000);
  });

  it("ignores archived bundles that still carry a total", async () => {
    // An archived empty shell left over from a single-item bundle merge
    // keeps its old total; that spend now lives on the surviving bundle,
    // so counting the shell as well would double-count it.
    const { service } = harness({
      bundles: [
        unarchived(105_309),
        archived(4_601, [member(4_601, "交通费", "交通费")]),
      ],
    });

    const result = await service.summary();

    expect(result.totalCostYen).toBe(105_309);
    expect(result.goodsCostYen).toBe(105_309);
    expect(result.transportCostYen).toBe(0);
    expect(result.netProfitYen).toBe(-105_309);
  });

  it("raises the total when an unarchived bundle is added", async () => {
    const archivedOnly = harness({ bundles: [archived(4_601)] });
    const withActive = harness({
      bundles: [archived(4_601), unarchived(12_000)],
    });

    await expect(archivedOnly.service.summary()).resolves.toMatchObject({
      totalCostYen: 0,
      goodsCostYen: 0,
    });
    await expect(withActive.service.summary()).resolves.toMatchObject({
      totalCostYen: 12_000,
      goodsCostYen: 12_000,
    });
  });

  it("splits wang and long costs with per-payer category subtotals and defaults missing payer to wang", async () => {
    const { service } = harness({
      bundles: [
        // Legacy bundle without payer -> defaults to wang
        unarchived(20_000, [member(20_000, "mercari", "Mercari")]),
        // Wang transport
        unarchived(
          628,
          [
            member(628, "manual_purchase", "站外购买", {
              sourceData: { platform: "交通费" },
            }),
          ],
          null,
          "wang",
        ),
        // Long luggage shipping 1 (600 CNY -> 14,160 JPY)
        unarchived(
          14_160,
          [
            member(14_160, "manual_purchase", "站外购买", {
              sourceData: { platform: "邮费" },
            }),
          ],
          "邮费",
          "long",
        ),
        // Long luggage shipping 2 (750 CNY -> 17,700 JPY)
        unarchived(
          17_700,
          [
            member(17_700, "manual_purchase", "站外购买", {
              sourceData: { platform: "行李托运" },
            }),
          ],
          null,
          "long",
        ),
      ],
      salePrice: 60_000,
    });

    const result = await service.summary();

    expect(result.wangCostYen).toBe(20_628);
    expect(result.longCostYen).toBe(31_860);
    expect(result.wang).toEqual({
      goods: 20_000,
      transport: 628,
      postage: 0,
      other: 0,
      total: 20_628,
    });
    expect(result.long).toEqual({
      goods: 0,
      transport: 0,
      postage: 31_860,
      other: 0,
      total: 31_860,
    });
    expect(result.totalCostYen).toBe(52_488);
    expect(result.wangCostYen + result.longCostYen).toBe(result.totalCostYen);
    expect(result.netProfitYen).toBe(7_512);
  });
});
