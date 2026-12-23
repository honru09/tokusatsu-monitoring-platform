/**
 * Ledger view-model for the purchase-records panel.
 *
 * Canonical 4-category cost classification (商品 / 路费 / 邮费 / 其他成本)
 * shared in parity with apps/api/src/finance/ledger-category.ts:
 * - Pure functions only; the UI renders what these return.
 * - Unknown / unrecognized platform strings classify as "other-cost" so
 *   non-goods operating expenses never silently inflate goods cost.
 */

export type LedgerCategory = "goods" | "transport" | "shipping" | "other-cost";

export const LEDGER_CATEGORIES: readonly LedgerCategory[] = [
  "goods",
  "transport",
  "shipping",
  "other-cost",
] as const;

export const LEDGER_CATEGORY_LABELS: Record<LedgerCategory, string> = {
  goods: "商品",
  transport: "路费",
  shipping: "邮费",
  "other-cost": "其他成本",
};

export const LEDGER_CATEGORY_SUMMARY_LABELS: Record<LedgerCategory, string> = {
  goods: "商品成本",
  transport: "路费",
  shipping: "邮费",
  "other-cost": "其他成本",
};

/**
 * Canonical `platform` string persisted into existing platform / sourceData.platform
 * fields when registering a cost entry (no schema changes required).
 */
export const LEDGER_CATEGORY_PLATFORM_CANONICAL: Record<
  Exclude<LedgerCategory, "goods">,
  string
> = {
  transport: "交通费",
  shipping: "邮费",
  "other-cost": "其他成本",
};

export type LedgerPurchaseLike = {
  purchaseAmount: number;
  amountAllocated?: boolean;
  note?: string | null;
  platform?: string | null;
  item: {
    titleRaw?: string | null;
    titleZh?: string | null;
    sourceData?: unknown;
    source?: { key?: string | null; displayName?: string | null } | null;
  };
};

export type LedgerBundleLike = {
  id: string;
  totalPurchaseAmount: number;
  purchasedAt: string;
  note?: string | null;
  inventoryOrder?: { platform?: string | null } | null;
  purchases: LedgerPurchaseLike[];
};

export type LedgerCostBreakdown = {
  goodsCostYen: number;
  transportCostYen: number;
  postageCostYen: number;
  otherCostYen: number;
  totalCostYen: number;
};

export type LedgerCostShare = {
  category: LedgerCategory;
  label: string;
  amountYen: number;
  sharePct: number;
  shareLabel: string;
};

const TRANSPORT_PATTERN =
  /路费|交通|车费|电车|地铁|公交|打车|出租车|油费|过路费|停车费|通行费|交通費|電車|運賃|移動費|駐車|transport|transit|commute|travel[\s_-]*fee|fare|taxi|parking/i;

const SHIPPING_PATTERN =
  /邮费|运费|快递|寄送|返送|转运|物流|送料|郵送|宅配|postage|shipping|freight|delivery|courier|\bems\b|\bdhl\b|\bfedex\b|\bups\b|yamato|sagawa|jp[\s_-]*post/i;

const EXPLICIT_OTHER_COST_PATTERN =
  /其他成本|其它成本|其他费用|其它费用|成本费|杂费|包装|耗材|纸箱|手续费|代购费|服务费|平台费|税费|关税|仓储|维护费|その他|手数料|梱包|資材|関税|諸経費|経費|^(?:其他|其它|成本)$|other[\s_-]*cost|other[\s_-]*fee|\bmisc\b|packaging|packing|customs|handling|commission|expense|^other$/i;

const GOODS_PLATFORM_PATTERN =
  /mercari|メルカリ|煤炉|yahoo[\s_-]*auctions?|yahoo!オークション|ヤフオク|雅虎拍卖|雅虎日拍|日拍|yahoo[\s_-]*fleamarket|yahoo!フリマ|paypayフリマ|paypay[\s_-]*fleamarket|雅虎跳蚤|雅虎闲置|yahoo[\s_-]*shopping|yahoo!ショッピング|雅虎购物|rakuma|ラクマ|fril|乐天跳蚤|乐天二手|rakuten|楽天|乐天|jimoty|ジモティー|jmty|吉莫蒂|surugaya|駿河屋|骏河屋|mandarake|まんだらけ|曼陀罗|amazon|亚马逊|hard[\s_-]*off|book[\s_-]*off|hobby[\s_-]*off|lashinbang|らしんばん|指南针|amiami|あみあみ|bandai|プレミアムバンダイ|魂商店|tamashii|animate|アニメイト|2nd[\s_-]*street|セカンドストリート|xianyu|闲鱼|鹹魚|goofish|taobao|淘宝|pdd|拼多多|\bjd\b|京东|weidian|微店|千岛|实体店|中古店|线下店|线下交易|线下购买|现金交易|面交|firecrawl|apify|playwright_page|public_page|manual_purchase|站外购买|站外商品|^(?:商品|goods|offline|mock)$|本地测试来源/i;

function normalizePlatformText(value: string | null | undefined): string {
  if (typeof value !== "string") return "";
  return value.replace(/\u3000/g, " ").trim().replace(/\s+/g, " ");
}

function matchExplicitCostCategory(
  normalized: string,
): Exclude<LedgerCategory, "goods"> | null {
  if (!normalized) return null;
  if (TRANSPORT_PATTERN.test(normalized)) return "transport";
  if (SHIPPING_PATTERN.test(normalized)) return "shipping";
  if (EXPLICIT_OTHER_COST_PATTERN.test(normalized)) return "other-cost";
  return null;
}

/**
 * Pure 4-category classifier for a single platform / source label.
 *
 * Priority:
 * 1. Explicit transport / postage / other-cost keywords (case & alias tolerant)
 * 2. Known goods marketplaces & off-catalog goods aliases
 * 3. Unknown or empty platform -> "other-cost"
 */
export function classifyPlatform(
  platform: string | null | undefined,
): LedgerCategory {
  const normalized = normalizePlatformText(platform);
  if (!normalized) return "other-cost";
  const explicitCost = matchExplicitCostCategory(normalized);
  if (explicitCost) return explicitCost;
  if (GOODS_PLATFORM_PATTERN.test(normalized)) return "goods";
  return "other-cost";
}

function readSourceDataPlatform(sourceData: unknown): string {
  if (!sourceData || typeof sourceData !== "object") return "";
  const platform = (sourceData as { platform?: unknown }).platform;
  return typeof platform === "string" ? normalizePlatformText(platform) : "";
}

/** Resolve the effective user-facing platform label for a purchase member. */
export function effectivePurchasePlatform(
  purchase: LedgerPurchaseLike,
  bundlePlatform?: string | null,
): string {
  const directPlatform = normalizePlatformText(purchase.platform);
  if (directPlatform) return directPlatform;

  const sourceKey = normalizePlatformText(purchase.item.source?.key);
  const sourceDisplay = normalizePlatformText(purchase.item.source?.displayName);
  const sourceDataPlatform = readSourceDataPlatform(purchase.item.sourceData);

  if (sourceKey.toLowerCase() === "manual_purchase") {
    if (sourceDataPlatform) return sourceDataPlatform;
    const inheritedBundlePlatform = normalizePlatformText(bundlePlatform);
    if (inheritedBundlePlatform) return inheritedBundlePlatform;
    return sourceDisplay || sourceKey;
  }

  if (sourceDataPlatform) return sourceDataPlatform;
  return sourceDisplay || sourceKey || normalizePlatformText(bundlePlatform);
}

/** Classify one purchase row into one of the four ledger categories. */
export function ledgerCategory(
  purchase: LedgerPurchaseLike,
  bundlePlatform?: string | null,
): LedgerCategory {
  const directPlatform = normalizePlatformText(purchase.platform);
  if (directPlatform) return classifyPlatform(directPlatform);

  const sourceKey = normalizePlatformText(purchase.item.source?.key);
  const sourceDisplay = normalizePlatformText(purchase.item.source?.displayName);
  const sourceDataPlatform = readSourceDataPlatform(purchase.item.sourceData);

  if (sourceKey.toLowerCase() === "manual_purchase") {
    if (sourceDataPlatform) return classifyPlatform(sourceDataPlatform);
    const inheritedBundlePlatform = normalizePlatformText(bundlePlatform);
    if (inheritedBundlePlatform) return classifyPlatform(inheritedBundlePlatform);
    return "goods";
  }

  if (sourceDataPlatform) return classifyPlatform(sourceDataPlatform);

  // Explicit cost signal in either displayName or key always wins
  // (e.g. legacy row where key="ジモティー", displayName="邮费").
  const displayCost = matchExplicitCostCategory(sourceDisplay);
  if (displayCost) return displayCost;
  const keyCost = matchExplicitCostCategory(sourceKey);
  if (keyCost) return keyCost;

  if (sourceDisplay && GOODS_PLATFORM_PATTERN.test(sourceDisplay)) {
    return "goods";
  }
  if (sourceKey && GOODS_PLATFORM_PATTERN.test(sourceKey)) {
    return "goods";
  }

  const inheritedBundlePlatform = normalizePlatformText(bundlePlatform);
  if (inheritedBundlePlatform) {
    return classifyPlatform(inheritedBundlePlatform);
  }
  return "other-cost";
}

export function isCostCategory(category: LedgerCategory): boolean {
  return category !== "goods";
}

/** True when every member in the bundle is an operating-cost entry (not goods). */
export function isPureCostBundle(bundle: LedgerBundleLike): boolean {
  const bundlePlatform = bundle.inventoryOrder?.platform ?? null;
  if (bundle.purchases.length === 0) {
    return isCostCategory(classifyPlatform(bundlePlatform));
  }
  return bundle.purchases.every((purchase) =>
    isCostCategory(ledgerCategory(purchase, bundlePlatform)),
  );
}

/** Primary category for labelling a pure-cost bundle or summarizing a bundle. */
export function bundlePrimaryCategory(bundle: LedgerBundleLike): LedgerCategory {
  const bundlePlatform = bundle.inventoryOrder?.platform ?? null;
  if (bundle.purchases.length === 0) {
    return classifyPlatform(bundlePlatform);
  }
  const categories = bundle.purchases.map((purchase) =>
    ledgerCategory(purchase, bundlePlatform),
  );
  if (categories.includes("goods")) return "goods";
  return categories[0] ?? "other-cost";
}

/** Split bundles into goods bundles (including mixed checkouts) vs pure cost bundles. */
export function splitBundlesByKind<T extends LedgerBundleLike>(
  bundles: readonly T[],
): { goodsBundles: T[]; costBundles: T[] } {
  const goodsBundles: T[] = [];
  const costBundles: T[] = [];
  for (const bundle of bundles) {
    if (isPureCostBundle(bundle)) {
      costBundles.push(bundle);
    } else {
      goodsBundles.push(bundle);
    }
  }
  return { goodsBundles, costBundles };
}

function addCategoryAmount(
  totals: Record<LedgerCategory, number>,
  category: LedgerCategory,
  amount: number,
) {
  totals[category] += amount;
}

/**
 * Compute authoritative 4-category cost totals across bundles so that:
 * goodsCostYen + transportCostYen + postageCostYen + otherCostYen === totalCostYen.
 *
 * Handles both per-item allocated bundles and unallocated bundle-total
 * checkouts (where individual purchaseAmount is 0 and totalPurchaseAmount
 * holds the paid total).
 */
export function summarizeLedgerCosts(
  bundles: readonly LedgerBundleLike[],
): LedgerCostBreakdown {
  const totals: Record<LedgerCategory, number> = {
    goods: 0,
    transport: 0,
    shipping: 0,
    "other-cost": 0,
  };
  let totalCostYen = 0;

  for (const bundle of bundles) {
    const bundleTotal = bundle.totalPurchaseAmount;
    totalCostYen += bundleTotal;
    const bundlePlatform = bundle.inventoryOrder?.platform ?? null;

    if (bundle.purchases.length === 0) {
      addCategoryAmount(totals, classifyPlatform(bundlePlatform), bundleTotal);
      continue;
    }

    const memberEntries = bundle.purchases.map((purchase) => ({
      category: ledgerCategory(purchase, bundlePlatform),
      amount: purchase.amountAllocated === false ? 0 : purchase.purchaseAmount,
      allocated: purchase.amountAllocated !== false,
    }));
    const allAllocated = memberEntries.every((entry) => entry.allocated);
    const allocatedSum = memberEntries.reduce(
      (sum, entry) => sum + entry.amount,
      0,
    );

    if (allAllocated && (allocatedSum > 0 || bundleTotal === 0)) {
      for (const entry of memberEntries) {
        addCategoryAmount(totals, entry.category, entry.amount);
      }
      const delta = bundleTotal - allocatedSum;
      if (delta !== 0) {
        const primary =
          memberEntries.find((entry) => entry.category === "goods")?.category ??
          memberEntries[0]!.category;
        addCategoryAmount(totals, primary, delta);
      }
      continue;
    }

    // Unallocated bundle_total: if all members share one category, assign the
    // full total to it; otherwise split evenly by member count with rounding
    // remainder on the first member so totals reconcile exactly.
    const uniqueCategories = new Set(memberEntries.map((entry) => entry.category));
    if (uniqueCategories.size === 1) {
      addCategoryAmount(totals, memberEntries[0]!.category, bundleTotal);
    } else {
      const base = Math.trunc(bundleTotal / memberEntries.length);
      let remainder = bundleTotal - base * memberEntries.length;
      for (const entry of memberEntries) {
        const extra = remainder !== 0 ? Math.sign(remainder) : 0;
        remainder -= extra;
        addCategoryAmount(totals, entry.category, base + extra);
      }
    }
  }

  return {
    goodsCostYen: totals.goods,
    transportCostYen: totals.transport,
    postageCostYen: totals.shipping,
    otherCostYen: totals["other-cost"],
    totalCostYen,
  };
}

const pctFormat = new Intl.NumberFormat("zh-CN", {
  maximumFractionDigits: 1,
});

/** Build the 4 ordered category rows with exact Yen amounts and share percentages. */
export function ledgerCostShares(
  breakdown: LedgerCostBreakdown,
): LedgerCostShare[] {
  const byCategory: Record<LedgerCategory, number> = {
    goods: breakdown.goodsCostYen,
    transport: breakdown.transportCostYen,
    shipping: breakdown.postageCostYen,
    "other-cost": breakdown.otherCostYen,
  };
  const denominator = breakdown.totalCostYen;
  return LEDGER_CATEGORIES.map((category) => {
    const amountYen = byCategory[category];
    const sharePct =
      denominator > 0 ? Math.max(0, (amountYen * 100) / denominator) : 0;
    const shareLabel =
      amountYen <= 0 || denominator <= 0
        ? "0%"
        : sharePct < 0.1
          ? "<0.1%"
          : `${pctFormat.format(sharePct)}%`;
    return {
      category,
      label: LEDGER_CATEGORY_SUMMARY_LABELS[category],
      amountYen,
      sharePct,
      shareLabel,
    };
  });
}

const ANOMALY_NOTE_PATTERN = /待确认|清零|重复登记|误登记|对不上|存疑/;

/**
 * A bundle needs a second look when its total was zeroed (duplicate /
 * false registration cleanup) or its note says confirmation is pending.
 */
export function bundleAnomaly(bundle: LedgerBundleLike): string | null {
  const note = `${bundle.note ?? ""} ${bundle.purchases
    .map((purchase) => purchase.note ?? "")
    .join(" ")}`;
  if (/待确认|存疑|对不上/.test(note)) return "待确认";
  if (bundle.totalPurchaseAmount === 0) return "已清零";
  if (ANOMALY_NOTE_PATTERN.test(note)) return "已处理";
  return null;
}

export type LedgerFilter = "all" | "goods" | "cost" | "anomaly" | LedgerCategory;

export function bundleMatchesFilter(
  bundle: LedgerBundleLike,
  filter: LedgerFilter,
): boolean {
  if (filter === "all") return true;
  if (filter === "anomaly") return bundleAnomaly(bundle) !== null;
  const bundlePlatform = bundle.inventoryOrder?.platform ?? null;
  const categories =
    bundle.purchases.length > 0
      ? bundle.purchases.map((purchase) =>
          ledgerCategory(purchase, bundlePlatform),
        )
      : [classifyPlatform(bundlePlatform)];
  if (filter === "goods") return categories.includes("goods");
  if (filter === "cost") return categories.some((c) => c !== "goods");
  return categories.includes(filter);
}

export function bundleMatchesQuery(
  bundle: LedgerBundleLike,
  query: string,
): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const bundlePlatform = bundle.inventoryOrder?.platform ?? null;
  const haystack = [
    bundle.note ?? "",
    bundlePlatform ?? "",
    ...bundle.purchases.flatMap((purchase) => [
      purchase.item.titleRaw ?? "",
      purchase.item.titleZh ?? "",
      purchase.item.source?.displayName ?? "",
      effectivePurchasePlatform(purchase, bundlePlatform),
      LEDGER_CATEGORY_LABELS[ledgerCategory(purchase, bundlePlatform)],
      purchase.note ?? "",
    ]),
  ]
    .join(" ")
    .toLowerCase();
  return haystack.includes(needle);
}

/** Per-category subtotals over the loaded bundles (row amounts). */
export function categorySubtotals(
  bundles: readonly LedgerBundleLike[],
): { category: LedgerCategory; total: number; count: number }[] {
  const totals = new Map<LedgerCategory, { total: number; count: number }>();
  for (const bundle of bundles) {
    const bundlePlatform = bundle.inventoryOrder?.platform ?? null;
    for (const purchase of bundle.purchases) {
      const category = ledgerCategory(purchase, bundlePlatform);
      const entry = totals.get(category) ?? { total: 0, count: 0 };
      entry.total += purchase.purchaseAmount;
      entry.count += 1;
      totals.set(category, entry);
    }
  }
  return LEDGER_CATEGORIES.filter((category) => totals.has(category)).map(
    (category) => ({ category, ...totals.get(category)! }),
  );
}

const monthKeyFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Tokyo",
  year: "numeric",
  month: "2-digit",
});

/** "2026-12" in JST, so a late-night purchase lands in the right month. */
export function ledgerMonthKey(iso: string): string {
  const parts = monthKeyFormat.formatToParts(new Date(iso));
  const year = parts.find((part) => part.type === "year")?.value ?? "";
  const month = parts.find((part) => part.type === "month")?.value ?? "";
  return `${year}-${month}`;
}

export function ledgerMonthLabel(key: string): string {
  const [year, month] = key.split("-");
  return `${year} 年 ${Number(month)} 月`;
}

/** Group bundles by month (newest first) with a subtotal per month. */
export function groupBundlesByMonth<T extends LedgerBundleLike>(
  bundles: readonly T[],
): { key: string; label: string; subtotal: number; bundles: T[] }[] {
  const groups = new Map<string, T[]>();
  for (const bundle of bundles) {
    const key = ledgerMonthKey(bundle.purchasedAt);
    const list = groups.get(key) ?? [];
    list.push(bundle);
    groups.set(key, list);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (a < b ? 1 : -1))
    .map(([key, list]) => ({
      key,
      label: ledgerMonthLabel(key),
      subtotal: list.reduce((sum, bundle) => sum + bundle.totalPurchaseAmount, 0),
      bundles: list,
    }));
}
