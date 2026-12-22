// @vitest-environment jsdom

import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PurchaseRecordsPanel,
  type PurchaseBundleLike,
  type PurchaseRecordLike,
} from "./purchase-records-panel";

function makeRecord(
  id: string,
  amount: number,
  key: string,
  displayName: string,
  title: string,
  extra?: {
    sourceData?: unknown;
    imageUrl?: string;
    note?: string;
  },
): PurchaseRecordLike {
  return {
    id,
    itemId: `item-${id}`,
    bundleId: `bundle-${id}`,
    purchaseAmount: amount,
    amountAllocated: true,
    purchasedAt: "2026-12-20T05:00:00Z",
    note: extra?.note ?? null,
    receipts: [],
    item: {
      id: `item-${id}`,
      titleRaw: title,
      titleZh: title,
      sourceData: extra?.sourceData ?? null,
      source: { key, displayName },
      images: extra?.imageUrl ? [{ url: extra.imageUrl }] : [],
    },
  };
}

function makeBundle(
  id: string,
  total: number,
  purchasedAt: string,
  purchases: PurchaseRecordLike[],
  extra?: { note?: string; inventoryOrderPlatform?: string },
): PurchaseBundleLike {
  return {
    id,
    pricingMode: "per_item",
    totalPurchaseAmount: total,
    currency: "JPY",
    purchasedAt,
    note: extra?.note ?? null,
    version: 1,
    inventoryOrder: extra?.inventoryOrderPlatform
      ? { platform: extra.inventoryOrderPlatform }
      : null,
    purchases,
  };
}

describe("PurchaseRecordsPanel", () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  });

  function renderPanel(
    bundles: PurchaseBundleLike[],
    overrides: Record<string, unknown> = {},
  ) {
    const purchases = bundles.flatMap((b) => b.purchases);
    const grandTotal = bundles.reduce((sum, b) => sum + b.totalPurchaseAmount, 0);
    act(() => {
      root.render(
        <PurchaseRecordsPanel
          purchases={purchases}
          bundles={bundles}
          bundleCount={bundles.length}
          bundleGrandTotal={grandTotal}
          bundlePage={1}
          bundlePageCount={1}
          bundlesLoading={false}
          bundlesError=""
          exchangeRate={0.048}
          onOpenItem={vi.fn()}
          onOpenImages={vi.fn()}
          onViewReceipt={vi.fn()}
          onEditBundle={vi.fn()}
          onOpenHistory={vi.fn()}
          onLoadMoreBundles={vi.fn()}
          onRetryBundles={vi.fn()}
          {...overrides}
        />,
      );
    });
  }

  it("renders all 5 summary numbers (total + 4 categories with share) and profit basis note", () => {
    const bundles = [
      makeBundle("g1", 10_000, "2026-12-20T05:00:00Z", [
        makeRecord("r1", 10_000, "mercari", "Mercari", "真骨雕 假面骑士空我"),
      ]),
      makeBundle("t1", 600, "2026-12-20T06:00:00Z", [
        makeRecord("r2", 600, "manual_purchase", "站外购买", "秋叶原往返电车", {
          sourceData: { platform: "交通费" },
        }),
      ]),
      makeBundle(
        "p1",
        1_000,
        "2026-12-19T06:00:00Z",
        [makeRecord("r3", 1_000, "manual_purchase", "站外购买", "国际邮费")],
        { inventoryOrderPlatform: "邮费" },
      ),
      makeBundle("o1", 400, "2026-12-18T06:00:00Z", [
        makeRecord("r4", 400, "unknown_platform", "未知杂项", "打包纸箱"),
      ]),
    ];

    renderPanel(bundles);

    const brick = host.querySelector('[data-testid="ledger-summary-brick"]')!;
    expect(brick.textContent).toContain("总投入");
    expect(brick.textContent).toContain("¥12,000");
    expect(brick.textContent).toContain("总收入 − 总投入");

    expect(
      host.querySelector('[data-testid="ledger-summary-goods"]')?.textContent,
    ).toContain("商品成本");
    expect(
      host.querySelector('[data-testid="ledger-summary-goods"]')?.textContent,
    ).toContain("¥10,000");
    expect(
      host.querySelector('[data-testid="ledger-summary-goods"]')?.textContent,
    ).toContain("83.3%");

    expect(
      host.querySelector('[data-testid="ledger-summary-transport"]')
        ?.textContent,
    ).toContain("路费");
    expect(
      host.querySelector('[data-testid="ledger-summary-transport"]')
        ?.textContent,
    ).toContain("¥600");
    expect(
      host.querySelector('[data-testid="ledger-summary-transport"]')
        ?.textContent,
    ).toContain("5%");

    expect(
      host.querySelector('[data-testid="ledger-summary-shipping"]')
        ?.textContent,
    ).toContain("邮费");
    expect(
      host.querySelector('[data-testid="ledger-summary-shipping"]')
        ?.textContent,
    ).toContain("¥1,000");

    expect(
      host.querySelector('[data-testid="ledger-summary-other-cost"]')
        ?.textContent,
    ).toContain("其他成本");
    expect(
      host.querySelector('[data-testid="ledger-summary-other-cost"]')
        ?.textContent,
    ).toContain("¥400");
  });

  it("splits goods and operating costs into separate default sections with distinct cost visuals", () => {
    const bundles = [
      makeBundle("g1", 8_000, "2026-12-20T05:00:00Z", [
        makeRecord("r1", 8_000, "jimoty", "ジモティー", "DX腰带套装"),
      ]),
      makeBundle("t1", 628, "2026-12-20T06:00:00Z", [
        makeRecord("r2", 628, "manual_purchase", "站外购买", "面交电车费", {
          sourceData: { platform: "交通费" },
        }),
      ]),
    ];

    renderPanel(bundles);

    const goodsSection = host.querySelector('[data-ledger-section="goods"]');
    const costSection = host.querySelector('[data-ledger-section="cost"]');
    expect(goodsSection).not.toBeNull();
    expect(costSection).not.toBeNull();

    expect(goodsSection!.textContent).toContain("商品采购 · 1 笔");
    expect(goodsSection!.textContent).toContain("DX腰带套装");
    expect(goodsSection!.textContent).not.toContain("面交电车费");

    expect(costSection!.textContent).toContain("路费与运营成本 · 1 笔");
    expect(costSection!.textContent).toContain("路费支出");
    expect(costSection!.textContent).toContain("面交电车费");
    // Cost entry must never render a product image / image button placeholder
    expect(costSection!.querySelector("img")).toBeNull();
    expect(costSection!.querySelector('button[aria-label*="图片"]')).toBeNull();
    expect(
      costSection!.querySelector('[data-entry-kind="cost"][data-cost-category="transport"]'),
    ).not.toBeNull();
  });

  it("filters to a single category when clicking a summary breakdown tile", () => {
    const bundles = [
      makeBundle("g1", 8_000, "2026-12-20T05:00:00Z", [
        makeRecord("r1", 8_000, "mercari", "Mercari", "DX腰带"),
      ]),
      makeBundle("t1", 628, "2026-12-20T06:00:00Z", [
        makeRecord("r2", 628, "交通费", "交通费", "取货路费"),
      ]),
    ];

    renderPanel(bundles);
    const transportBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="ledger-summary-transport"]',
    )!;
    act(() => transportBtn.click());

    expect(transportBtn.getAttribute("aria-pressed")).toBe("true");
    expect(host.textContent).toContain("取货路费");
    expect(host.textContent).not.toContain("DX腰带");
  });

  it("handles extreme 8-digit amounts and long unbreakable titles cleanly", () => {
    const bundles = [
      makeBundle("big", 99_999_999, "2026-12-20T05:00:00Z", [
        makeRecord(
          "r1",
          99_999_999,
          "mercari",
          "Mercari",
          "SUPERLONGUNBREAKABLEKAMENRIDERCOLLECTOREDITIONTITLE1234567890",
        ),
      ]),
    ];
    renderPanel(bundles);
    const totalEl = host.querySelector('[data-testid="ledger-total-cost"]');
    expect(totalEl?.textContent).toBe("¥99,999,999");
    expect(totalEl?.className).toContain("text-[20px]");
    const goodsTileAmount = host.querySelector(
      '[data-testid="ledger-summary-goods"] strong',
    );
    expect(goodsTileAmount?.className).toContain("text-[12px]");
  });

  it("enforces 390px layout contracts: >=44px tap targets, single-line labels, min-w-0, no bare outline-none", () => {
    const bundles = [
      makeBundle("g1", 10_000, "2026-12-20T05:00:00Z", [
        makeRecord("r1", 10_000, "mercari", "Mercari", "真骨雕空我"),
      ]),
      makeBundle("t1", 628, "2026-12-20T06:00:00Z", [
        makeRecord("r2", 628, "manual_purchase", "站外购买", "取货电车费", {
          sourceData: { platform: "交通费" },
        }),
      ]),
      makeBundle("z1", 0, "2026-12-19T06:00:00Z", [
        makeRecord("r3", 0, "mercari", "Mercari", "重复登记"),
      ], { note: "来源待确认" }),
    ];

    renderPanel(bundles, { onOpenManualRegistration: vi.fn() });

    // Every button except full-width multi-line title links must declare >=44px height (min-h-11 / min-h-12 / h-12)
    const buttons = [...host.querySelectorAll("button")];
    const controlButtons = buttons.filter(
      (btn) => !btn.className.includes("line-clamp-2"),
    );
    expect(controlButtons.length).toBeGreaterThanOrEqual(10);
    for (const btn of controlButtons) {
      expect(btn.className).toMatch(/\b(min-h-11|min-h-12|h-11|h-12)\b/);
      expect(btn.className).not.toContain("outline-none");
    }

    // 4-category summary grid uses 2 columns on 390px mobile and single-line labels
    const summaryGrid = host.querySelector('[aria-label="成本分类汇总"]')!;
    expect(summaryGrid.className).toContain("grid-cols-2");
    for (const id of [
      "ledger-summary-goods",
      "ledger-summary-transport",
      "ledger-summary-shipping",
      "ledger-summary-other-cost",
    ]) {
      const tile = host.querySelector(`[data-testid="${id}"]`)!;
      expect(tile.className).toContain("min-w-0");
      expect(tile.className).toContain("min-h-11");
      const nowrapNodes = [...tile.querySelectorAll(".whitespace-nowrap")];
      expect(nowrapNodes.length).toBeGreaterThanOrEqual(3);
    }

    // Filter row handles narrow viewports with overflow-x-auto + whitespace-nowrap chips
    const filterBar = host.querySelector('[aria-label="购买记录筛选"]')!;
    expect(filterBar.className).toContain("overflow-x-auto");
    for (const chip of [...filterBar.querySelectorAll("button")]) {
      expect(chip.className).toContain("whitespace-nowrap");
      expect(chip.className).toContain("min-h-11");
    }
  });
});
