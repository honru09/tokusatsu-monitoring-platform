/**
 * Ledger view-model for the purchase-records panel.
 *
 * Borrowed from open-source inventory ledgers (InvenTree stock history,
 * ERPNext/Odoo stock ledger, Part-DB lots): entries are grouped by
 * month with subtotals, split into goods vs. running costs
 * (transport / postage), and anomalous rows (zeroed duplicates,
 * pending-confirmation notes) are flagged instead of blending in.
 * Pure functions only — the panel renders what these return.
 */

export type LedgerCategory = "goods" | "transport" | "shipping" | "other-cost";

export const LEDGER_CATEGORY_LABELS: Record<LedgerCategory, string> = {
  goods: "商品",
  transport: "交通费",
  shipping: "邮费",
  "other-cost": "其他成本",
};

type LedgerPurchaseLike = {
  purchaseAmount: number;
  note?: string | null;
  item: {
    titleRaw?: string | null;
    titleZh?: string | null;
    source: { key: string; displayName: string };
  };
};

type LedgerBundleLike = {
  id: string;
  totalPurchaseAmount: number;
  purchasedAt: string;
  note?: string | null;
  purchases: LedgerPurchaseLike[];
};

const COST_SOURCE_PATTERN = /交通|邮费|运费|返送|transport|shipping|postage/i;

/** Classify one purchase row by its source/platform label. */
export function ledgerCategory(purchase: LedgerPurchaseLike): LedgerCategory {
  const label = `${purchase.item.source.key} ${purchase.item.source.displayName}`;
  if (/交通|transport/i.test(label)) return "transport";
  if (/邮费|运费|返送|shipping|postage/i.test(label)) return "shipping";
  if (COST_SOURCE_PATTERN.test(label)) return "other-cost";
  return "goods";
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
  const categories = bundle.purchases.map(ledgerCategory);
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
  const haystack = [
    bundle.note ?? "",
    ...bundle.purchases.flatMap((purchase) => [
      purchase.item.titleRaw ?? "",
      purchase.item.titleZh ?? "",
      purchase.item.source.displayName,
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
    for (const purchase of bundle.purchases) {
      const category = ledgerCategory(purchase);
      const entry = totals.get(category) ?? { total: 0, count: 0 };
      entry.total += purchase.purchaseAmount;
      entry.count += 1;
      totals.set(category, entry);
    }
  }
  return (Object.keys(LEDGER_CATEGORY_LABELS) as LedgerCategory[])
    .filter((category) => totals.has(category))
    .map((category) => ({ category, ...totals.get(category)! }));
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
