import { describe, expect, it } from "vitest";
import {
  LEDGER_CATEGORY_PLATFORM_CANONICAL,
  bundleAnomaly,
  bundleMatchesFilter,
  bundleMatchesQuery,
  bundlePrimaryCategory,
  categorySubtotals,
  classifyPlatform,
  effectivePurchasePlatform,
  groupBundlesByMonth,
  isPureCostBundle,
  ledgerCategory,
  ledgerCostShares,
  ledgerMonthKey,
  splitBundlesByKind,
  summarizeLedgerCosts,
} from "./purchase-ledger";

const row = (
  amount: number,
  key: string,
  displayName: string,
  title = "仮面ライダー",
  note?: string,
  extra?: {
    amountAllocated?: boolean;
    sourceData?: unknown;
    platform?: string | null;
  },
) => ({
  purchaseAmount: amount,
  amountAllocated: extra?.amountAllocated ?? true,
  note: note ?? null,
  platform: extra?.platform ?? null,
  item: {
    titleRaw: title,
    sourceData: extra?.sourceData,
    source: { key, displayName },
  },
});

const bundle = (
  id: string,
  total: number,
  purchasedAt: string,
  purchases: ReturnType<typeof row>[],
  note?: string,
  inventoryOrderPlatform?: string | null,
) => ({
  id,
  totalPurchaseAmount: total,
  purchasedAt,
  note: note ?? null,
  inventoryOrder:
    inventoryOrderPlatform !== undefined
      ? { platform: inventoryOrderPlatform }
      : null,
  purchases,
});

describe("classifyPlatform", () => {
  it("classifies known goods marketplaces across case and aliases", () => {
    expect(classifyPlatform("mercari")).toBe("goods");
    expect(classifyPlatform("MERCARI")).toBe("goods");
    expect(classifyPlatform("メルカリ")).toBe("goods");
    expect(classifyPlatform("煤炉")).toBe("goods");
    expect(classifyPlatform("Yahoo!オークション")).toBe("goods");
    expect(classifyPlatform("yahoo_fleamarket")).toBe("goods");
    expect(classifyPlatform("Yahoo!ショッピング")).toBe("goods");
    expect(classifyPlatform("PayPayフリマ")).toBe("goods");
    expect(classifyPlatform("ジモティー")).toBe("goods");
    expect(classifyPlatform("JIMOTY")).toBe("goods");
    expect(classifyPlatform("駿河屋")).toBe("goods");
    expect(classifyPlatform("Mandarake")).toBe("goods");
    expect(classifyPlatform("闲鱼")).toBe("goods");
    expect(classifyPlatform("实体店")).toBe("goods");
    expect(classifyPlatform("manual_purchase")).toBe("goods");
  });

  it("classifies transport aliases case-insensitively", () => {
    expect(classifyPlatform("交通费")).toBe("transport");
    expect(classifyPlatform("路费")).toBe("transport");
    expect(classifyPlatform("交通費")).toBe("transport");
    expect(classifyPlatform("TRANSPORT")).toBe("transport");
    expect(classifyPlatform("往返电车费")).toBe("transport");
    expect(classifyPlatform("地铁")).toBe("transport");
    expect(classifyPlatform("Parking")).toBe("transport");
  });

  it("classifies postage/shipping aliases case-insensitively", () => {
    expect(classifyPlatform("邮费")).toBe("shipping");
    expect(classifyPlatform("国际运费")).toBe("shipping");
    expect(classifyPlatform("返送")).toBe("shipping");
    expect(classifyPlatform("POSTAGE")).toBe("shipping");
    expect(classifyPlatform("Shipping")).toBe("shipping");
    expect(classifyPlatform("EMS")).toBe("shipping");
    expect(classifyPlatform("送料")).toBe("shipping");
  });

  it("classifies explicit other-cost labels and falls back unknown/empty platforms to other-cost", () => {
    expect(classifyPlatform("其他成本")).toBe("other-cost");
    expect(classifyPlatform("包装费")).toBe("other-cost");
    expect(classifyPlatform("杂费")).toBe("other-cost");
    expect(classifyPlatform("手续费")).toBe("other-cost");
    expect(classifyPlatform("OTHER_COST")).toBe("other-cost");
    expect(classifyPlatform("misc")).toBe("other-cost");
    // Unknown & blank platforms must never inflate goods cost.
    expect(classifyPlatform("未知渠道XYZ")).toBe("other-cost");
    expect(classifyPlatform("unknown_vendor")).toBe("other-cost");
    expect(classifyPlatform("")).toBe("other-cost");
    expect(classifyPlatform("   ")).toBe("other-cost");
    expect(classifyPlatform(null)).toBe("other-cost");
    expect(classifyPlatform(undefined)).toBe("other-cost");
  });

  it("keeps canonical registration platforms round-trip consistent", () => {
    expect(classifyPlatform(LEDGER_CATEGORY_PLATFORM_CANONICAL.transport)).toBe(
      "transport",
    );
    expect(classifyPlatform(LEDGER_CATEGORY_PLATFORM_CANONICAL.shipping)).toBe(
      "shipping",
    );
    expect(
      classifyPlatform(LEDGER_CATEGORY_PLATFORM_CANONICAL["other-cost"]),
    ).toBe("other-cost");
  });
});

describe("ledgerCategory & effectivePurchasePlatform", () => {
  it("splits goods, transport, postage, and unknown/other-cost rows", () => {
    expect(ledgerCategory(row(1000, "mercari", "Mercari"))).toBe("goods");
    expect(ledgerCategory(row(628, "交通费", "交通费"))).toBe("transport");
    expect(ledgerCategory(row(1430, "ジモティー", "邮费"))).toBe("shipping");
    expect(ledgerCategory(row(300, "mystery_vendor", "神秘杂项"))).toBe(
      "other-cost",
    );
  });

  it("resolves off-catalog manual_purchase rows from sourceData.platform or bundle platform", () => {
    const withSourceData = row(628, "manual_purchase", "站外购买", "秋叶原电车", undefined, {
      sourceData: { platform: "交通费" },
    });
    expect(ledgerCategory(withSourceData)).toBe("transport");
    expect(effectivePurchasePlatform(withSourceData)).toBe("交通费");

    const withBundlePlatform = row(1430, "manual_purchase", "站外购买", "EMS国际寄送");
    expect(ledgerCategory(withBundlePlatform, "邮费")).toBe("shipping");
    expect(effectivePurchasePlatform(withBundlePlatform, "邮费")).toBe("邮费");

    const withUnknownManualPlatform = row(
      450,
      "manual_purchase",
      "站外购买",
      "纸箱胶带",
      undefined,
      { sourceData: { platform: "自定开销" } },
    );
    expect(ledgerCategory(withUnknownManualPlatform)).toBe("other-cost");

    const plainManualGoods = row(9800, "manual_purchase", "站外购买", "站外腰带");
    expect(ledgerCategory(plainManualGoods)).toBe("goods");
  });
});

describe("summarizeLedgerCosts & ledgerCostShares", () => {
  it("breaks down total into goods, transport, postage, and other-cost with exact reconciliation", () => {
    const bundles = [
      bundle("g1", 12_000, "2026-12-20T05:00:00Z", [
        row(0, "mercari", "Mercari", "腰带A", undefined, { amountAllocated: false }),
        row(0, "mercari", "Mercari", "腰带B", undefined, { amountAllocated: false }),
      ]),
      bundle("m1", 5_628, "2026-12-20T06:00:00Z", [
        row(5_000, "jimoty", "ジモティー", "面交三件"),
        row(628, "manual_purchase", "站外购买", "往返电车", undefined, {
          sourceData: { platform: "交通费" },
        }),
      ]),
      bundle(
        "p1",
        1_430,
        "2026-12-19T06:00:00Z",
        [row(1_430, "manual_purchase", "站外购买", "寄送邮费")],
        undefined,
        "邮费",
      ),
      bundle("o1", 942, "2026-12-18T06:00:00Z", [
        row(942, "custom_misc", "未知渠道", "包装气泡膜"),
      ]),
    ];

    const summary = summarizeLedgerCosts(bundles);
    expect(summary).toEqual({
      goodsCostYen: 17_000,
      transportCostYen: 628,
      postageCostYen: 1_430,
      otherCostYen: 942,
      totalCostYen: 20_000,
    });
    expect(
      summary.goodsCostYen +
        summary.transportCostYen +
        summary.postageCostYen +
        summary.otherCostYen,
    ).toBe(summary.totalCostYen);

    const shares = ledgerCostShares(summary);
    expect(shares.map((s) => [s.category, s.amountYen, s.shareLabel])).toEqual([
      ["goods", 17_000, "85%"],
      ["transport", 628, "3.1%"],
      ["shipping", 1_430, "7.2%"],
      ["other-cost", 942, "4.7%"],
    ]);
  });

  it("handles zero total cleanly without NaN shares", () => {
    const summary = summarizeLedgerCosts([]);
    expect(summary.totalCostYen).toBe(0);
    expect(ledgerCostShares(summary).every((s) => s.shareLabel === "0%")).toBe(
      true,
    );
  });
});

describe("splitBundlesByKind", () => {
  it("separates pure cost bundles from goods/mixed bundles", () => {
    const goodsOnly = bundle("g", 5000, "2026-12-20T05:00:00Z", [
      row(5000, "jimoty", "ジモティー"),
    ]);
    const mixed = bundle("m", 5628, "2026-12-20T05:30:00Z", [
      row(5000, "jimoty", "ジモティー"),
      row(628, "交通费", "交通费"),
    ]);
    const pureCost = bundle("c", 628, "2026-12-20T06:00:00Z", [
      row(628, "交通费", "交通费"),
    ]);

    expect(isPureCostBundle(goodsOnly)).toBe(false);
    expect(isPureCostBundle(mixed)).toBe(false);
    expect(isPureCostBundle(pureCost)).toBe(true);
    expect(bundlePrimaryCategory(pureCost)).toBe("transport");

    const split = splitBundlesByKind([goodsOnly, mixed, pureCost]);
    expect(split.goodsBundles.map((b) => b.id)).toEqual(["g", "m"]);
    expect(split.costBundles.map((b) => b.id)).toEqual(["c"]);
  });
});

describe("bundleAnomaly", () => {
  it("flags zeroed duplicates and pending confirmation", () => {
    expect(
      bundleAnomaly(
        bundle(
          "a",
          0,
          "2026-10-22T00:00:00Z",
          [row(0, "mercari", "Mercari")],
          "重复登记清理",
        ),
      ),
    ).toBe("已清零");
    expect(
      bundleAnomaly(
        bundle(
          "b",
          2200,
          "2026-10-22T00:00:00Z",
          [row(2200, "mercari", "Mercari")],
          "来源待确认",
        ),
      ),
    ).toBe("待确认");
    expect(
      bundleAnomaly(
        bundle("c", 500, "2026-10-22T00:00:00Z", [row(500, "mercari", "Mercari")]),
      ),
    ).toBeNull();
  });
});

describe("filters and search", () => {
  const bundles = [
    bundle("a", 5000, "2026-12-20T05:00:00Z", [
      row(5000, "jimoty", "ジモティー", "面交三件"),
    ]),
    bundle("b", 628, "2026-12-20T06:00:00Z", [
      row(628, "交通费", "交通费", "取货交通费"),
    ]),
    bundle(
      "c",
      0,
      "2026-10-22T00:00:00Z",
      [row(0, "mercari", "Mercari", "HG扭蛋")],
      "已清零",
    ),
  ];
  it("filters by kind", () => {
    expect(
      bundles.filter((b) => bundleMatchesFilter(b, "cost")).map((b) => b.id),
    ).toEqual(["b"]);
    expect(
      bundles.filter((b) => bundleMatchesFilter(b, "anomaly")).map((b) => b.id),
    ).toEqual(["c"]);
    expect(
      bundles.filter((b) => bundleMatchesFilter(b, "goods")).map((b) => b.id),
    ).toEqual(["a", "c"]);
    expect(
      bundles.filter((b) => bundleMatchesFilter(b, "transport")).map((b) => b.id),
    ).toEqual(["b"]);
  });
  it("searches title, platform, category label and note", () => {
    expect(bundleMatchesQuery(bundles[0], "面交")).toBe(true);
    expect(bundleMatchesQuery(bundles[1], "路费")).toBe(true);
    expect(bundleMatchesQuery(bundles[1], "mercari")).toBe(false);
    expect(bundleMatchesQuery(bundles[2], "清零")).toBe(true);
    expect(bundleMatchesQuery(bundles[0], "  ")).toBe(true);
  });
});

describe("subtotals and month grouping", () => {
  it("sums per category", () => {
    const subtotals = categorySubtotals([
      bundle("a", 5628, "2026-12-20T05:00:00Z", [
        row(5000, "jimoty", "ジモティー"),
        row(628, "交通费", "交通费"),
      ]),
    ]);
    expect(subtotals).toEqual([
      { category: "goods", total: 5000, count: 1 },
      { category: "transport", total: 628, count: 1 },
    ]);
  });
  it("groups by JST month, newest first, with subtotals", () => {
    // 2026-11-30T16:30Z is 2026-12-01 01:30 in Tokyo.
    expect(ledgerMonthKey("2026-11-30T16:30:00Z")).toBe("2026-12");
    const groups = groupBundlesByMonth([
      bundle("a", 100, "2026-10-05T00:00:00Z", [row(100, "mercari", "Mercari")]),
      bundle("b", 200, "2026-12-05T00:00:00Z", [row(200, "mercari", "Mercari")]),
      bundle("c", 300, "2026-12-20T00:00:00Z", [row(300, "mercari", "Mercari")]),
    ]);
    expect(groups.map((g) => [g.key, g.subtotal])).toEqual([
      ["2026-12", 500],
      ["2026-10", 100],
    ]);
    expect(groups[0].label).toBe("2026 年 12 月");
  });
});
