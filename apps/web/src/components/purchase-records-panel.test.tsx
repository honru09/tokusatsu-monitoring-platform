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
  extra?: {
    note?: string;
    inventoryOrderPlatform?: string;
    payer?: "wang" | "long";
  },
): PurchaseBundleLike {
  return {
    id,
    pricingMode: "per_item",
    totalPurchaseAmount: total,
    currency: "JPY",
    payer: extra?.payer ?? "wang",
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

  it("renders compact black brick with total, 王/龙 payer split, linked 4-category strip, and concise rule", () => {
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
        14_160,
        "2026-12-19T06:00:00Z",
        [makeRecord("r3", 14_160, "manual_purchase", "站外购买", "行李箱托运1")],
        { inventoryOrderPlatform: "邮费", payer: "long" },
      ),
      makeBundle(
        "o1",
        400,
        "2026-12-18T06:00:00Z",
        [makeRecord("r4", 400, "unknown_platform", "未知杂项", "打包纸箱")],
        { payer: "wang" },
      ),
    ];

    renderPanel(bundles);

    const brick = host.querySelector('[data-testid="ledger-summary-brick"]')!;
    expect(brick.textContent).toContain("总投入");
    expect(brick.textContent).toContain("¥25,160");
    expect(
      host.querySelector('[data-testid="ledger-payer-wang"]')?.textContent,
    ).toContain("¥11,000");
    expect(
      host.querySelector('[data-testid="ledger-payer-long"]')?.textContent,
    ).toContain("¥14,160");

    expect(
      host.querySelector('[data-testid="ledger-summary-goods"]')?.textContent,
    ).toContain("商品 ¥10,000");
    expect(
      host.querySelector('[data-testid="ledger-summary-transport"]')?.textContent,
    ).toContain("路费 ¥600");
    expect(
      host.querySelector('[data-testid="ledger-summary-shipping"]')?.textContent,
    ).toContain("邮费 ¥14,160");
    expect(
      host.querySelector('[data-testid="ledger-summary-other-cost"]')?.textContent,
    ).toContain("其他 ¥400");

    // Clicking 龙支出 filters rows to Long AND updates category strip to Long's subtotals
    const longTile = host.querySelector<HTMLButtonElement>(
      '[data-testid="ledger-payer-long"]',
    )!;
    act(() => longTile.click());
    expect(longTile.getAttribute("aria-pressed")).toBe("true");
    expect(
      host.querySelector('[data-testid="ledger-summary-goods"]')?.textContent,
    ).toContain("商品 ¥0");
    expect(
      host.querySelector('[data-testid="ledger-summary-shipping"]')?.textContent,
    ).toContain("邮费 ¥14,160");
    expect(host.querySelectorAll('[data-testid="ledger-row"]')).toHaveLength(1);
    expect(host.textContent).toContain("行李箱托运1");
    expect(host.textContent).not.toContain("真骨雕 假面骑士空我");
  });

  it("renders compact bill-stream rows without redundant '单件购买', distinguishes Long visually, and expands details on click", () => {
    const onEditBundle = vi.fn();
    const bundles = [
      makeBundle("g1", 8_000, "2026-12-20T05:00:00Z", [
        makeRecord("r1", 8_000, "jimoty", "ジモティー", "DX腰带套装"),
      ]),
      makeBundle(
        "p1",
        17_700,
        "2026-12-20T06:00:00Z",
        [
          makeRecord("r2", 17_700, "manual_purchase", "站外购买", "行李箱托运750元", {
            sourceData: { platform: "邮费" },
          }),
        ],
        { note: "机场托运", payer: "long" },
      ),
    ];

    renderPanel(bundles, { onEditBundle });

    // No repetitive "单件购买" filler heading on rows
    expect(host.textContent).not.toContain("单件购买");
    // No confusing "分段全部" chip copy
    expect(host.textContent).not.toContain("分段全部");

    const rows = [...host.querySelectorAll('[data-testid="ledger-row"]')];
    expect(rows).toHaveLength(2);
    const longRow = rows.find((el) => el.getAttribute("data-payer") === "long")!;
    const wangRow = rows.find((el) => el.getAttribute("data-payer") === "wang")!;
    expect(longRow.className).toContain("border-l-[#0d9488]");
    expect(
      longRow.querySelector('[data-testid="ledger-row-payer-badge"]')?.textContent,
    ).toBe("龙");
    expect(
      wangRow.querySelector('[data-testid="ledger-row-payer-badge"]')?.textContent,
    ).toBe("王");
    // Cost entry never renders product image
    expect(longRow.querySelector("img")).toBeNull();

    // Details are collapsed until clicked
    expect(host.querySelector('[data-testid="ledger-row-detail-p1"]')).toBeNull();
    const toggle = host.querySelector<HTMLButtonElement>(
      '[data-testid="ledger-row-toggle-p1"]',
    )!;
    act(() => toggle.click());
    const detail = host.querySelector('[data-testid="ledger-row-detail-p1"]')!;
    expect(detail).not.toBeNull();
    expect(detail.textContent).toContain("机场托运");
    expect(detail.textContent).toContain("支出人：龙");

    const editBtn = [...detail.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("编辑"),
    )!;
    act(() => editBtn.click());
    expect(onEditBundle).toHaveBeenCalledWith(bundles[1]);
  });

  it("combines plain type filter (全部/商品/成本/待核对) with payer filter (全员/王/龙) without conflict", () => {
    const bundles = [
      makeBundle("g1", 8_000, "2026-12-20T05:00:00Z", [
        makeRecord("r1", 8_000, "mercari", "Mercari", "王的商品"),
      ], { payer: "wang" }),
      makeBundle("t1", 628, "2026-12-20T06:00:00Z", [
        makeRecord("r2", 628, "交通费", "交通费", "王的路费"),
      ], { payer: "wang" }),
      makeBundle("p1", 14_160, "2026-12-20T07:00:00Z", [
        makeRecord("r3", 14_160, "邮费", "邮费", "龙的托运"),
      ], { payer: "long" }),
    ];

    renderPanel(bundles);
    const costBtn = [...host.querySelectorAll('[aria-label="购买记录筛选"] button')].find(
      (b) => b.textContent === "成本",
    ) as HTMLButtonElement;
    act(() => costBtn.click());
    expect(host.querySelectorAll('[data-testid="ledger-row"]')).toHaveLength(2);

    const longFilterBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="ledger-filter-payer-long"]',
    )!;
    act(() => longFilterBtn.click());
    expect(host.querySelectorAll('[data-testid="ledger-row"]')).toHaveLength(1);
    expect(host.textContent).toContain("龙的托运");
    expect(host.textContent).not.toContain("王的路费");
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
    expect(totalEl?.className).toContain("text-[18px]");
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
      ], { payer: "long" }),
      makeBundle("z1", 0, "2026-12-19T06:00:00Z", [
        makeRecord("r3", 0, "mercari", "Mercari", "重复登记"),
      ], { note: "来源待确认" }),
    ];

    renderPanel(bundles, { onOpenManualRegistration: vi.fn() });

    const buttons = [...host.querySelectorAll("button")];
    expect(buttons.length).toBeGreaterThanOrEqual(10);
    for (const btn of buttons) {
      expect(btn.className).toMatch(
        /(?:^|\s)(min-h-11|min-h-12|min-h-\[60px\]|h-11|h-12)(?:\s|$)/,
      );
      expect(btn.className).not.toContain("outline-none");
    }

    const filterBar = host.querySelector('[aria-label="购买记录筛选"]')!;
    expect(filterBar.className).toContain("overflow-x-auto");
    for (const chip of [...filterBar.querySelectorAll("button")]) {
      expect(chip.className).toContain("whitespace-nowrap");
      expect(chip.className).toContain("min-h-11");
    }
    const payerBar = host.querySelector('[aria-label="按支出人筛选"]')!;
    for (const chip of [...payerBar.querySelectorAll("button")]) {
      expect(chip.className).toContain("whitespace-nowrap");
      expect(chip.className).toContain("min-h-11");
    }
  });
});
