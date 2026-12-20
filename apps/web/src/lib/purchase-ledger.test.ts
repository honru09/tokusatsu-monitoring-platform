import { describe, expect, it } from "vitest";
import {
  bundleAnomaly,
  bundleMatchesFilter,
  bundleMatchesQuery,
  categorySubtotals,
  groupBundlesByMonth,
  ledgerCategory,
  ledgerMonthKey,
} from "./purchase-ledger";

const row = (
  amount: number,
  key: string,
  displayName: string,
  title = "仮面ライダー",
  note?: string,
) => ({
  purchaseAmount: amount,
  note: note ?? null,
  item: { titleRaw: title, source: { key, displayName } },
});

const bundle = (
  id: string,
  total: number,
  purchasedAt: string,
  purchases: ReturnType<typeof row>[],
  note?: string,
) => ({ id, totalPurchaseAmount: total, purchasedAt, note: note ?? null, purchases });

describe("ledgerCategory", () => {
  it("splits goods from transport and postage costs", () => {
    expect(ledgerCategory(row(1000, "mercari", "Mercari"))).toBe("goods");
    expect(ledgerCategory(row(628, "交通费", "交通费"))).toBe("transport");
    expect(ledgerCategory(row(1430, "ジモティー", "邮费"))).toBe("shipping");
  });
});

describe("bundleAnomaly", () => {
  it("flags zeroed duplicates and pending confirmation", () => {
    expect(bundleAnomaly(bundle("a", 0, "2026-10-22T00:00:00Z", [row(0, "mercari", "Mercari")], "重复登记清理"))).toBe("已清零");
    expect(bundleAnomaly(bundle("b", 2200, "2026-10-22T00:00:00Z", [row(2200, "mercari", "Mercari")], "来源待确认"))).toBe("待确认");
    expect(bundleAnomaly(bundle("c", 500, "2026-10-22T00:00:00Z", [row(500, "mercari", "Mercari")]))).toBeNull();
  });
});

describe("filters and search", () => {
  const bundles = [
    bundle("a", 5000, "2026-12-20T05:00:00Z", [row(5000, "jimoty", "ジモティー", "面交三件")]),
    bundle("b", 628, "2026-12-20T06:00:00Z", [row(628, "交通费", "交通费", "取货交通费")]),
    bundle("c", 0, "2026-10-22T00:00:00Z", [row(0, "mercari", "Mercari", "HG扭蛋")], "已清零"),
  ];
  it("filters by kind", () => {
    expect(bundles.filter((b) => bundleMatchesFilter(b, "cost")).map((b) => b.id)).toEqual(["b"]);
    expect(bundles.filter((b) => bundleMatchesFilter(b, "anomaly")).map((b) => b.id)).toEqual(["c"]);
    expect(bundles.filter((b) => bundleMatchesFilter(b, "goods")).map((b) => b.id)).toEqual(["a", "c"]);
  });
  it("searches title, platform and note", () => {
    expect(bundleMatchesQuery(bundles[0], "面交")).toBe(true);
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
