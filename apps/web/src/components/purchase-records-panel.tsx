"use client";

import React, { useState } from "react";
import { EmptyState } from "./empty-state";
import { fmtCny, fmtYen, itemDisplayTitle } from "../lib/listing-display";
import { marketplaceSourceName } from "../lib/source-label";
import {
  authoritativePurchaseTotal,
  standalonePurchaseRecords,
} from "../lib/purchase-history";
import {
  LEDGER_CATEGORY_LABELS,
  bundleAnomaly,
  bundleMatchesFilter,
  bundleMatchesQuery,
  bundlePrimaryCategory,
  effectivePurchasePlatform,
  groupBundlesByMonth,
  isCostCategory,
  isPureCostBundle,
  ledgerCategory,
  ledgerCostShares,
  splitBundlesByKind,
  summarizeLedgerCosts,
  type LedgerCategory,
  type LedgerCostBreakdown,
  type LedgerFilter,
} from "../lib/purchase-ledger";

export type PurchaseRecordItemLike = {
  id: string;
  titleRaw: string;
  titleZh?: string | null;
  sourceUrl?: string;
  sourceData?: unknown;
  source: { key: string; displayName: string };
  images?: { url: string }[];
  product?: { titleZh?: string | null } | null;
};

export type PurchaseRecordLike = {
  id: string;
  itemId: string;
  bundleId?: string | null;
  purchaseAmount: number;
  amountAllocated?: boolean;
  purchasedAt: string;
  note?: string | null;
  receipts: { id: string; fileName: string }[];
  item: PurchaseRecordItemLike;
  bundle?: { id?: string | null } | null;
};

export type PurchaseBundleLike<
  TRecord extends PurchaseRecordLike = PurchaseRecordLike,
> = {
  id: string;
  pricingMode: "per_item" | "bundle_total";
  totalPurchaseAmount: number;
  currency: string;
  purchasedAt: string;
  note?: string | null;
  archivedAt?: string | null;
  version: number;
  inventoryOrder?: { platform?: string | null } | null;
  purchases: TRecord[];
};

type IconProps = { className?: string };

function EditIcon({ className = "h-4 w-4" }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z" />
    </svg>
  );
}

function HistoryIcon({ className = "h-4 w-4" }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
      <path d="M3 3v5h5" />
      <path d="M12 7v5l3 2" />
    </svg>
  );
}

function PhotoIcon({ className = "h-5 w-5" }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <circle cx="9" cy="10" r="1.5" />
      <path d="M21 15l-5-5L5 21" />
    </svg>
  );
}

function TransportCostIcon({ className = "h-5 w-5" }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <rect x="5" y="3" width="14" height="14" rx="3" />
      <path d="M5 11h14" />
      <path d="M9 14h.01M15 14h.01" />
      <path d="M8 17l-2 4M16 17l2 4" />
    </svg>
  );
}

function PostageCostIcon({ className = "h-5 w-5" }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M3 7.5 12 3l9 4.5-9 4.5L3 7.5Z" />
      <path d="M3 7.5V16.5L12 21l9-4.5V7.5" />
      <path d="M12 12v9" />
    </svg>
  );
}

function OtherCostIcon({ className = "h-5 w-5" }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M5 3h14v18l-3-2-2 2-2-2-2 2-2-2-3 2V3Z" />
      <path d="M9 8h6M9 12h6" />
    </svg>
  );
}

function CostCategoryIcon({
  category,
  className = "h-5 w-5",
}: {
  category: Exclude<LedgerCategory, "goods">;
  className?: string;
}) {
  if (category === "transport") {
    return <TransportCostIcon className={className} />;
  }
  if (category === "shipping") {
    return <PostageCostIcon className={className} />;
  }
  return <OtherCostIcon className={className} />;
}

const COST_VISUAL: Record<
  Exclude<LedgerCategory, "goods">,
  {
    cardClass: string;
    rowClass: string;
    iconBoxClass: string;
    badgeClass: string;
    headingLabel: string;
  }
> = {
  transport: {
    cardClass: "border-l-[3px] border-l-[#0284c7] bg-[#f0f9ff] ring-[#bae6fd]",
    rowClass: "rounded-xl bg-[#f0f9ff] px-2.5 border-l-[3px] border-l-[#0284c7]",
    iconBoxClass: "bg-[#e0f2fe] text-[#075985]",
    badgeClass: "bg-[#e0f2fe] text-[#075985]",
    headingLabel: "路费支出",
  },
  shipping: {
    cardClass: "border-l-[3px] border-l-[#d97706] bg-[#fffbeb] ring-[#fde68a]",
    rowClass: "rounded-xl bg-[#fffbeb] px-2.5 border-l-[3px] border-l-[#d97706]",
    iconBoxClass: "bg-[#fef3c7] text-[#92400e]",
    badgeClass: "bg-[#fef3c7] text-[#92400e]",
    headingLabel: "邮费支出",
  },
  "other-cost": {
    cardClass: "border-l-[3px] border-l-[#52525b] bg-[#f4f4f5] ring-[#d4d4d8]",
    rowClass: "rounded-xl bg-[#f4f4f5] px-2.5 border-l-[3px] border-l-[#52525b]",
    iconBoxClass: "bg-[#e4e4e7] text-[#3f3f46]",
    badgeClass: "bg-[#e4e4e7] text-[#3f3f46]",
    headingLabel: "其他成本",
  },
};

const SUMMARY_DOT_COLOR: Record<LedgerCategory, string> = {
  goods: "bg-[#60a5fa]",
  transport: "bg-[#38bdf8]",
  shipping: "bg-[#fbbf24]",
  "other-cost": "bg-[#a1a1aa]",
};

const fmtDate = (value?: string | null) =>
  value
    ? new Intl.DateTimeFormat("zh-CN", {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      }).format(new Date(value))
    : "平台未提供";

function amountSizeClass(formatted: string, hero = false): string {
  const len = formatted.length;
  if (hero) {
    if (len >= 11) return "text-[20px] leading-7";
    if (len >= 9) return "text-[23px] leading-8";
    return "text-[26px] leading-8";
  }
  if (len >= 11) return "text-[12px] leading-4";
  if (len >= 9) return "text-[13px] leading-5";
  return "text-[15px] leading-5";
}

function displayPlatformLabel(
  purchase: PurchaseRecordLike,
  bundlePlatform?: string | null,
): string {
  const effective = effectivePurchasePlatform(purchase, bundlePlatform);
  const sourceKey = purchase.item.source.key;
  if (sourceKey !== "manual_purchase" && effective === purchase.item.source.displayName) {
    return marketplaceSourceName(
      sourceKey,
      purchase.item.source.displayName,
      purchase.item.sourceUrl,
    );
  }
  return effective || marketplaceSourceName(sourceKey, purchase.item.source.displayName);
}

export function PurchaseRecordsPanel<
  TRecord extends PurchaseRecordLike = PurchaseRecordLike,
  TBundle extends PurchaseBundleLike<TRecord> = PurchaseBundleLike<TRecord>,
>({
  purchases,
  bundles,
  bundleCount,
  bundleGrandTotal,
  bundlePage,
  bundlePageCount,
  bundlesLoading,
  bundlesError,
  exchangeRate,
  financeSummary,
  onOpenItem,
  onOpenImages,
  onViewReceipt,
  onEditBundle,
  onOpenHistory,
  onLoadMoreBundles,
  onRetryBundles,
  onOpenManualRegistration,
}: {
  purchases: TRecord[];
  bundles: TBundle[];
  bundleCount: number;
  bundleGrandTotal: number;
  bundlePage: number;
  bundlePageCount: number;
  bundlesLoading: boolean;
  bundlesError: string;
  exchangeRate?: number;
  financeSummary?: LedgerCostBreakdown | null;
  onOpenItem: (item: TRecord["item"]) => void;
  onOpenImages: (item: TRecord["item"]) => void;
  onViewReceipt: (purchase: TRecord, receiptId: string) => void;
  onEditBundle: (bundle: TBundle) => void;
  onOpenHistory: (bundle: TBundle) => void;
  onLoadMoreBundles: () => void;
  onRetryBundles: () => void;
  onOpenManualRegistration?: (initialCategory?: LedgerCategory) => void;
}) {
  const standalonePurchases = standalonePurchaseRecords(purchases);
  const standaloneTotal = standalonePurchases.reduce(
    (sum, purchase) => sum + purchase.purchaseAmount,
    0,
  );
  const [ledgerQuery, setLedgerQuery] = useState("");
  const [ledgerFilter, setLedgerFilter] = useState<LedgerFilter>("all");
  const [expandedBundleId, setExpandedBundleId] = useState<string | null>(null);

  const loadedBreakdown = summarizeLedgerCosts(bundles);
  const authoritativeTotal = authoritativePurchaseTotal(
    financeSummary?.totalCostYen ?? bundleGrandTotal,
  );
  const costBreakdown: LedgerCostBreakdown = financeSummary
    ? {
        goodsCostYen: financeSummary.goodsCostYen,
        transportCostYen: financeSummary.transportCostYen,
        postageCostYen: financeSummary.postageCostYen,
        otherCostYen: financeSummary.otherCostYen,
        totalCostYen: financeSummary.totalCostYen,
      }
    : {
        ...loadedBreakdown,
        totalCostYen:
          loadedBreakdown.totalCostYen > 0
            ? loadedBreakdown.totalCostYen
            : authoritativeTotal,
      };
  const shares = ledgerCostShares(costBreakdown);
  const anomalyCount = bundles.filter(
    (bundle) => bundleAnomaly(bundle) !== null,
  ).length;
  const visibleBundles = bundles.filter(
    (bundle) =>
      bundleMatchesFilter(bundle, ledgerFilter) &&
      bundleMatchesQuery(bundle, ledgerQuery),
  );
  const filtering = ledgerFilter !== "all" || ledgerQuery.trim() !== "";
  const { goodsBundles, costBundles } = splitBundlesByKind(visibleBundles);
  const goodsSubtotal = goodsBundles.reduce(
    (sum, bundle) => sum + bundle.totalPurchaseAmount,
    0,
  );
  const costSubtotal = costBundles.reduce(
    (sum, bundle) => sum + bundle.totalPurchaseAmount,
    0,
  );
  const heroTotalFormatted = fmtYen(costBreakdown.totalCostYen);

  const renderPurchaseRow = (
    purchase: TRecord,
    options?: {
      isSingle?: boolean;
      bundlePlatform?: string | null;
      inPureCostCard?: boolean;
    },
  ) => {
    const isSingle = Boolean(options?.isSingle);
    const category = ledgerCategory(purchase, options?.bundlePlatform);
    const isCost = isCostCategory(category);
    const item = purchase.item;
    const title = itemDisplayTitle(item, "zh");
    const platformLabel = displayPlatformLabel(purchase, options?.bundlePlatform);

    if (isCost) {
      const visual = COST_VISUAL[category as Exclude<LedgerCategory, "goods">];
      return (
        <div
          key={purchase.id}
          data-entry-kind="cost"
          data-cost-category={category}
          className={`grid min-w-0 grid-cols-[40px_minmax(0,1fr)] items-start gap-3 py-2.5 ${
            options?.inPureCostCard
              ? "border-t border-black/[0.06] first:border-t-0"
              : `mt-2 ${visual.rowClass}`
          }`}
        >
          <div
            aria-hidden="true"
            className={`grid h-10 w-10 shrink-0 place-items-center rounded-xl ${visual.iconBoxClass}`}
          >
            <CostCategoryIcon
              category={category as Exclude<LedgerCategory, "goods">}
              className="h-5 w-5"
            />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <span
                className={`inline-flex whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-bold ${visual.badgeClass}`}
              >
                {LEDGER_CATEGORY_LABELS[category]}
              </span>
              <p className="min-w-0 break-words text-sm font-semibold leading-5 text-[#1d1d1f]">
                {title}
              </p>
            </div>
            <div className="mt-1 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-[11px] text-[#52525b]">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="whitespace-nowrap">{platformLabel}</span>
                {!isSingle && <time>{fmtDate(purchase.purchasedAt)}</time>}
                {purchase.amountAllocated === false ? (
                  <strong className="font-mono font-semibold tabular-nums text-[#3f3f46]">
                    计入打包总价
                  </strong>
                ) : !isSingle ? (
                  <strong className="font-mono font-semibold tabular-nums text-[#1d1d1f]">
                    {fmtYen(purchase.purchaseAmount)}
                  </strong>
                ) : null}
              </div>
              {purchase.receipts.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {purchase.receipts.map((receipt, index) => (
                    <button
                      key={receipt.id}
                      type="button"
                      onClick={() => onViewReceipt(purchase, receipt.id)}
                      title={receipt.fileName}
                      className="inline-flex min-h-11 items-center gap-1 whitespace-nowrap rounded-lg bg-white/90 px-3 text-[11px] font-semibold text-[#1d1d1f] ring-1 ring-black/10"
                    >
                      <PhotoIcon className="h-3.5 w-3.5" />
                      凭证{purchase.receipts.length > 1 ? index + 1 : ""}
                    </button>
                  ))}
                </div>
              )}
            </div>
            {purchase.note && (
              <p className="mt-1 whitespace-pre-wrap text-xs leading-5 text-[#52525b]">
                {purchase.note}
              </p>
            )}
          </div>
        </div>
      );
    }

    const firstImage = item.images?.[0]?.url;
    const hasImage = Boolean(firstImage);
    return (
      <div
        key={purchase.id}
        data-entry-kind="goods"
        className="grid min-w-0 grid-cols-[48px_minmax(0,1fr)] items-start gap-3 border-t border-ink/8 py-3 first:border-t-0"
      >
        <button
          type="button"
          onClick={() => (hasImage ? onOpenImages(item) : onOpenItem(item))}
          aria-label={hasImage ? `查看${title}的图片` : `查看${title}详情`}
          className="flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-fog ring-1 ring-ink/5"
        >
          {hasImage ? (
            <img
              src={firstImage}
              alt=""
              loading="lazy"
              className="h-12 w-12 rounded-lg object-cover ring-1 ring-ink/5"
            />
          ) : (
            <PhotoIcon className="h-5 w-5 text-[#52525b]" />
          )}
        </button>
        <div className="min-w-0">
          <button
            type="button"
            onClick={() => onOpenItem(item)}
            className="line-clamp-2 w-full min-w-0 break-words text-left text-sm font-semibold leading-5 text-[#1d1d1f] transition-colors hover:text-moss"
          >
            {title}
          </button>
          <div className="mt-1 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-[11px] text-[#52525b]">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="whitespace-nowrap">{platformLabel}</span>
              {!isSingle && <time>{fmtDate(purchase.purchasedAt)}</time>}
              {purchase.amountAllocated === false ? (
                <strong className="font-mono font-semibold tabular-nums text-[#3f3f46]">
                  计入打包总价
                </strong>
              ) : !isSingle ? (
                <strong className="font-mono font-semibold tabular-nums text-[#1d1d1f]">
                  {fmtYen(purchase.purchaseAmount)}
                </strong>
              ) : null}
            </div>
            {purchase.receipts.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                {purchase.receipts.map((receipt, index) => (
                  <button
                    key={receipt.id}
                    type="button"
                    onClick={() => onViewReceipt(purchase, receipt.id)}
                    title={receipt.fileName}
                    className="inline-flex min-h-11 items-center gap-1 whitespace-nowrap rounded-lg bg-fog px-3 text-[11px] font-semibold text-[#1d1d1f]"
                  >
                    <PhotoIcon className="h-3.5 w-3.5" />
                    凭证{purchase.receipts.length > 1 ? index + 1 : ""}
                  </button>
                ))}
              </div>
            )}
          </div>
          {purchase.note && (
            <p className="mt-1 whitespace-pre-wrap text-xs leading-5 text-[#52525b]">
              {purchase.note}
            </p>
          )}
        </div>
      </div>
    );
  };

  const renderBundleCard = (bundle: TBundle) => {
    const isSingle = bundle.purchases.length === 1;
    const anomaly = bundleAnomaly(bundle);
    const expanded = expandedBundleId === bundle.id;
    const pureCost = isPureCostBundle(bundle);
    const primaryCategory = bundlePrimaryCategory(bundle);
    const bundlePlatform = bundle.inventoryOrder?.platform ?? null;
    const costVisual =
      pureCost && isCostCategory(primaryCategory)
        ? COST_VISUAL[primaryCategory as Exclude<LedgerCategory, "goods">]
        : null;

    // Mixed bundle (goods + attached operating cost): surface split clearly.
    const bundleSplit =
      !pureCost && bundle.purchases.length > 1
        ? summarizeLedgerCosts([bundle])
        : null;
    const mixedCostTotal = bundleSplit
      ? bundleSplit.transportCostYen +
        bundleSplit.postageCostYen +
        bundleSplit.otherCostYen
      : 0;

    const cardHeading = pureCost
      ? isSingle && costVisual
        ? costVisual.headingLabel
        : `成本支出 · ${bundle.purchases.length} 项`
      : bundle.purchases.length > 1
        ? `打包购买 · ${bundle.purchases.length} 件`
        : "单件购买";

    return (
      <article
        key={bundle.id}
        data-entry-kind={pureCost ? "cost" : "goods"}
        data-cost-category={pureCost ? primaryCategory : undefined}
        className={`purchase-history-card min-w-0 w-full rounded-2xl p-3 shadow-sm ring-1 ${
          anomaly
            ? "bg-white ring-[#d97706]/60"
            : costVisual
              ? costVisual.cardClass
              : "bg-white ring-ink/5"
        }`}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h4 className="flex flex-wrap items-center gap-1.5 text-sm font-bold text-[#1d1d1f]">
              <span className="whitespace-nowrap">{cardHeading}</span>
              {anomaly && (
                <span className="whitespace-nowrap rounded-full bg-[#fef3c7] px-2 py-0.5 text-[11px] font-bold text-[#8a5200]">
                  {anomaly}
                </span>
              )}
              {mixedCostTotal > 0 && bundleSplit && (
                <span className="whitespace-nowrap rounded-full bg-[#e0f2fe] px-2 py-0.5 text-[11px] font-semibold text-[#075985]">
                  含成本 {fmtYen(mixedCostTotal)}
                </span>
              )}
            </h4>
            <p className="mt-1 text-[11px] tabular-nums text-[#52525b]">
              {fmtDate(bundle.purchasedAt)}
            </p>
          </div>
          <div className="shrink-0 text-right">
            <strong
              className={`block whitespace-nowrap font-mono text-lg font-bold tabular-nums ${
                anomaly
                  ? "text-[#52525b] line-through decoration-[#d97706] decoration-2"
                  : "text-[#1d1d1f]"
              }`}
            >
              {fmtYen(bundle.totalPurchaseAmount)}
            </strong>
            <span className="block whitespace-nowrap font-mono text-[11px] tabular-nums text-[#52525b]">
              {fmtCny(bundle.totalPurchaseAmount, exchangeRate)}
            </span>
          </div>
        </div>
        <div className="mt-2">
          {bundle.purchases.map((purchase) =>
            renderPurchaseRow(purchase, {
              isSingle,
              bundlePlatform,
              inPureCostCard: pureCost,
            }),
          )}
        </div>
        <div className="mt-2 border-t border-black/[0.08] pt-1">
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpandedBundleId(expanded ? null : bundle.id)}
            className="inline-flex min-h-11 items-center gap-1 whitespace-nowrap rounded-xl px-2 text-xs font-semibold text-[#005bb5]"
          >
            {expanded ? "收起详情" : "备注与操作"}
            <span aria-hidden="true">{expanded ? "▴" : "▾"}</span>
          </button>
          {expanded && (
            <div className="grid gap-2 pb-2">
              {bundle.note ? (
                <p className="whitespace-pre-wrap rounded-xl bg-white/80 px-3 py-2 text-xs leading-5 text-[#3f3f46] ring-1 ring-black/5">
                  {bundle.note}
                </p>
              ) : (
                <p className="px-1 text-xs text-[#52525b]">无备注</p>
              )}
              <div className="flex flex-wrap justify-end gap-2">
                <button
                  type="button"
                  onClick={() => onEditBundle(bundle)}
                  className="inline-flex min-h-11 items-center gap-1.5 whitespace-nowrap rounded-xl bg-[#f4f4f5] px-3 text-xs font-semibold text-[#1d1d1f]"
                >
                  <EditIcon className="h-4 w-4" />
                  编辑 / 改价
                </button>
                <button
                  type="button"
                  onClick={() => onOpenHistory(bundle)}
                  className="inline-flex min-h-11 items-center gap-1.5 whitespace-nowrap rounded-xl bg-transparent px-3 text-xs font-semibold text-[#3f3f46] hover:bg-black/5"
                >
                  <HistoryIcon className="h-4 w-4" />
                  变更历史
                </button>
              </div>
            </div>
          )}
        </div>
      </article>
    );
  };

  const renderMonthGroups = (list: TBundle[]) =>
    groupBundlesByMonth(list).map((group) => (
      <div key={group.key} className="grid min-w-0 grid-cols-1 gap-3">
        <div className="flex items-baseline justify-between gap-3 px-1 pt-1">
          <h4 className="whitespace-nowrap text-[13px] font-bold text-[#1d1d1f]">
            {group.label}
          </h4>
          <span className="whitespace-nowrap font-mono text-[11px] font-semibold tabular-nums text-[#52525b]">
            小计 {fmtYen(group.subtotal)}
          </span>
        </div>
        {group.bundles.map(renderBundleCard)}
      </div>
    ));

  return (
    <section
      aria-labelledby="purchase-records-title"
      className="ios-surface workspace-surface mb-4 rounded-[28px] border border-black/[0.06] bg-white p-4 shadow-[0_10px_30px_rgba(0,0,0,0.06)] sm:p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h2
            id="purchase-records-title"
            className="font-heading text-xl font-bold text-[#1d1d1f]"
          >
            购买记录
          </h2>
          <p className="mt-1 text-xs text-[#52525b]">
            {purchases.length} 条明细 · {bundleCount} 笔记录
            {bundles.length < bundleCount
              ? ` · 已载入 ${bundles.length} 笔`
              : ""}
          </p>
        </div>
        {onOpenManualRegistration && (
          <button
            type="button"
            onClick={() => onOpenManualRegistration("transport")}
            className="min-h-11 shrink-0 whitespace-nowrap rounded-full bg-[#101014] px-4 text-xs font-semibold text-white transition-colors hover:bg-[#27272a]"
          >
            记一笔成本
          </button>
        )}
      </div>

      <div
        className="mt-3 rounded-[20px] bg-[#101014] p-4 text-white"
        data-testid="ledger-summary-brick"
      >
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <span className="whitespace-nowrap text-xs font-semibold text-[#c4c4cc]">
            总投入
          </span>
          <span className="whitespace-nowrap font-mono text-xs font-medium tabular-nums text-[#c4c4cc]">
            {fmtCny(costBreakdown.totalCostYen, exchangeRate)}
          </span>
        </div>
        <strong
          data-testid="ledger-total-cost"
          className={`mt-1 block whitespace-nowrap font-mono font-bold tabular-nums text-white ${amountSizeClass(heroTotalFormatted, true)}`}
        >
          {heroTotalFormatted}
        </strong>
        <p className="mt-1.5 text-xs leading-5 text-[#c4c4cc]">
          利润按「总收入 − 总投入」计算；商品与路费、邮费、其他成本分开记账。
        </p>

        <div
          className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4"
          role="group"
          aria-label="成本分类汇总"
        >
          {shares.map((item) => {
            const active = ledgerFilter === item.category;
            const formatted = fmtYen(item.amountYen);
            return (
              <button
                key={item.category}
                type="button"
                aria-pressed={active}
                data-testid={`ledger-summary-${item.category}`}
                onClick={() =>
                  setLedgerFilter(active ? "all" : item.category)
                }
                className={`min-h-11 min-w-0 rounded-xl px-3 py-2.5 text-left transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2997ff] ${
                  active
                    ? "bg-white text-[#101014]"
                    : "bg-white/[0.08] text-white hover:bg-white/[0.14]"
                }`}
              >
                <div className="flex items-center justify-between gap-1">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span
                      aria-hidden="true"
                      className={`h-2 w-2 shrink-0 rounded-full ${SUMMARY_DOT_COLOR[item.category]}`}
                    />
                    <span
                      className={`whitespace-nowrap text-[11px] font-semibold ${
                        active ? "text-[#101014]" : "text-[#d4d4d8]"
                      }`}
                    >
                      {item.label}
                    </span>
                  </span>
                  <span
                    className={`shrink-0 whitespace-nowrap font-mono text-[11px] tabular-nums ${
                      active ? "text-[#52525b]" : "text-[#c4c4cc]"
                    }`}
                  >
                    {item.shareLabel}
                  </span>
                </div>
                <strong
                  className={`mt-1 block whitespace-nowrap font-mono font-bold tabular-nums ${amountSizeClass(formatted)}`}
                >
                  {formatted}
                </strong>
              </button>
            );
          })}
        </div>

        {anomalyCount > 0 && (
          <div className="mt-2.5 flex flex-wrap items-center gap-2">
            <button
              type="button"
              aria-pressed={ledgerFilter === "anomaly"}
              onClick={() =>
                setLedgerFilter(
                  ledgerFilter === "anomaly" ? "all" : "anomaly",
                )
              }
              className={`inline-flex min-h-11 items-center gap-1.5 whitespace-nowrap rounded-full px-3.5 text-xs font-semibold tabular-nums transition-colors ${
                ledgerFilter === "anomaly"
                  ? "bg-[#ff9f0a] text-[#101014]"
                  : "bg-[#ff9f0a]/15 text-[#fbbf24] hover:bg-[#ff9f0a]/25"
              }`}
            >
              待核对 {anomalyCount} 笔
            </button>
          </div>
        )}
      </div>

      <div className="mt-3 grid gap-2">
        <input
          type="search"
          value={ledgerQuery}
          onChange={(event) => setLedgerQuery(event.target.value)}
          placeholder="搜商品名、平台、成本类型或备注"
          aria-label="搜索购买记录"
          className="min-h-11 w-full rounded-xl border border-ink/10 bg-[#f4f4f5] px-3 text-sm text-[#1d1d1f] placeholder:text-[#52525b]"
        />
        <div
          className="flex gap-1.5 overflow-x-auto pb-0.5"
          role="group"
          aria-label="购买记录筛选"
        >
          {(
            [
              ["all", "分段全部"],
              ["goods", "只看商品"],
              ["cost", "只看成本"],
              ["anomaly", "待核对"],
            ] as [LedgerFilter, string][]
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              aria-pressed={ledgerFilter === value}
              onClick={() => setLedgerFilter(value)}
              className={`min-h-11 shrink-0 whitespace-nowrap rounded-full px-4 text-xs font-semibold transition-colors ${
                ledgerFilter === value
                  ? "bg-[#101014] text-white"
                  : "bg-[#f4f4f5] text-[#3f3f46] hover:bg-[#e4e4e7]"
              }`}
            >
              {label}
            </button>
          ))}
          {filtering && (
            <span className="inline-flex min-h-11 shrink-0 items-center whitespace-nowrap px-1 text-xs tabular-nums text-[#52525b]">
              已载入中 {visibleBundles.length} 笔
            </span>
          )}
        </div>
      </div>

      {bundlesLoading && bundles.length === 0 ? (
        <p role="status" className="py-8 text-center text-sm text-[#52525b]">
          正在读取购买记录…
        </p>
      ) : bundlesError && bundles.length === 0 ? (
        <div className="grid justify-items-center gap-3 py-8 text-center">
          <p role="alert" className="text-sm font-semibold text-rust">
            {bundlesError}
          </p>
          <button
            type="button"
            onClick={onRetryBundles}
            className="min-h-11 rounded-xl bg-[#f4f4f5] px-4 text-sm font-semibold text-[#1d1d1f]"
          >
            重新读取
          </button>
        </div>
      ) : bundles.length === 0 && standalonePurchases.length === 0 ? (
        <EmptyState
          art="receipt"
          title="暂无购买记录"
          description="登记商品或路费、邮费等成本后，会按类别分开展示在这里。"
        />
      ) : (
        <div className="purchase-history-list mt-3 grid min-w-0 grid-cols-1 gap-4">
          {filtering && visibleBundles.length === 0 && (
            <p
              role="status"
              className="rounded-2xl bg-[#f4f4f5] px-4 py-6 text-center text-sm text-[#52525b]"
            >
              已载入的记录里没有符合的。换个关键词，或加载更多后再筛。
            </p>
          )}

          {ledgerFilter === "all" ? (
            <>
              {goodsBundles.length > 0 && (
                <section
                  aria-labelledby="ledger-section-goods"
                  data-ledger-section="goods"
                  className="grid min-w-0 grid-cols-1 gap-3"
                >
                  <div className="flex items-baseline justify-between gap-2 border-b border-black/[0.08] pb-2">
                    <h3
                      id="ledger-section-goods"
                      className="whitespace-nowrap text-sm font-bold text-[#1d1d1f]"
                    >
                      商品采购 · {goodsBundles.length} 笔
                    </h3>
                    <span className="whitespace-nowrap font-mono text-xs font-semibold tabular-nums text-[#52525b]">
                      小计 {fmtYen(goodsSubtotal)}
                    </span>
                  </div>
                  {renderMonthGroups(goodsBundles)}
                </section>
              )}

              {costBundles.length > 0 && (
                <section
                  aria-labelledby="ledger-section-cost"
                  data-ledger-section="cost"
                  className={`grid min-w-0 grid-cols-1 gap-3 ${
                    goodsBundles.length > 0
                      ? "border-t border-black/[0.08] pt-4"
                      : ""
                  }`}
                >
                  <div className="flex items-baseline justify-between gap-2 border-b border-black/[0.08] pb-2">
                    <h3
                      id="ledger-section-cost"
                      className="whitespace-nowrap text-sm font-bold text-[#1d1d1f]"
                    >
                      路费与运营成本 · {costBundles.length} 笔
                    </h3>
                    <span className="whitespace-nowrap font-mono text-xs font-semibold tabular-nums text-[#52525b]">
                      小计 {fmtYen(costSubtotal)}
                    </span>
                  </div>
                  {renderMonthGroups(costBundles)}
                </section>
              )}
            </>
          ) : (
            renderMonthGroups(visibleBundles)
          )}

          {standalonePurchases.length > 0 && (
            <article className="purchase-history-card min-w-0 w-full rounded-2xl bg-white p-3 shadow-sm ring-1 ring-ink/5">
              <div className="flex items-center justify-between gap-3">
                <h3 className="text-sm font-bold text-[#1d1d1f]">
                  旧版单件记录
                </h3>
                <strong className="font-mono text-sm tabular-nums text-[#52525b]">
                  {fmtYen(standaloneTotal)}
                </strong>
              </div>
              <div className="mt-2">
                {standalonePurchases.map((purchase) =>
                  renderPurchaseRow(purchase),
                )}
              </div>
            </article>
          )}

          {bundlePage < bundlePageCount && (
            <button
              type="button"
              disabled={bundlesLoading}
              onClick={onLoadMoreBundles}
              className="min-h-11 rounded-xl bg-[#f4f4f5] px-4 text-sm font-semibold text-[#1d1d1f] disabled:opacity-45"
            >
              {bundlesLoading
                ? "正在读取…"
                : `加载更多记录（${bundles.length}/${bundleCount}）`}
            </button>
          )}
          {bundlesError && bundles.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-rust/8 px-3 py-2">
              <p role="alert" className="text-xs font-semibold text-rust">
                {bundlesError}
              </p>
              <button
                type="button"
                onClick={onRetryBundles}
                className="min-h-11 rounded-xl bg-white px-3 text-xs font-semibold text-[#1d1d1f]"
              >
                重试
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
