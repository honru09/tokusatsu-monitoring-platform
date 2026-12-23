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
  PAYER_LABELS,
  PURCHASE_PAYERS,
  bundleAnomaly,
  bundleMatchesFilter,
  bundleMatchesPayer,
  bundleMatchesQuery,
  bundlePrimaryCategory,
  effectivePurchasePlatform,
  groupBundlesByMonth,
  isCostCategory,
  isPureCostBundle,
  ledgerCategory,
  normalizePurchasePayer,
  summarizeLedgerCostsByPayer,
  type LedgerCategory,
  type LedgerCostBreakdown,
  type LedgerFilter,
  type LedgerFinanceSummary,
  type PayerFilter,
  type PurchasePayer,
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
  payer?: PurchasePayer | string | null;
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

function GoodsIcon({ className = "h-4 w-4" }: IconProps) {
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
      <path d="M6 8h12l1 12H5L6 8Z" />
      <path d="M9 8V6a3 3 0 0 1 6 0v2" />
    </svg>
  );
}

function PhotoIcon({ className = "h-4 w-4" }: IconProps) {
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

function TransportCostIcon({ className = "h-4 w-4" }: IconProps) {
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

function PostageCostIcon({ className = "h-4 w-4" }: IconProps) {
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

function OtherCostIcon({ className = "h-4 w-4" }: IconProps) {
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
  className = "h-4 w-4",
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

const COST_ICON_STYLE: Record<Exclude<LedgerCategory, "goods">, string> = {
  transport: "bg-[#e0f2fe] text-[#075985]",
  shipping: "bg-[#fef3c7] text-[#92400e]",
  "other-cost": "bg-[#e4e4e7] text-[#3f3f46]",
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

const fmtShortDate = (value?: string | null) =>
  value
    ? new Intl.DateTimeFormat("zh-CN", {
        month: "2-digit",
        day: "2-digit",
      }).format(new Date(value))
    : "—";

function amountSizeClass(formatted: string, hero = false): string {
  const len = formatted.length;
  if (hero) {
    if (len >= 11) return "text-[18px] leading-6";
    if (len >= 9) return "text-[21px] leading-7";
    return "text-[24px] leading-7";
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
  if (
    sourceKey !== "manual_purchase" &&
    effective === purchase.item.source.displayName
  ) {
    return marketplaceSourceName(
      sourceKey,
      purchase.item.source.displayName,
      purchase.item.sourceUrl,
    );
  }
  return (
    effective ||
    marketplaceSourceName(sourceKey, purchase.item.source.displayName)
  );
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
  financeSummary?: Partial<LedgerFinanceSummary> & LedgerCostBreakdown | null;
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
  const [payerFilter, setPayerFilter] = useState<PayerFilter>("all");
  const [expandedBundleId, setExpandedBundleId] = useState<string | null>(null);

  const loadedSummary = summarizeLedgerCostsByPayer(bundles);
  const authoritativeTotal = authoritativePurchaseTotal(
    financeSummary?.totalCostYen ?? bundleGrandTotal,
  );

  const summary: LedgerFinanceSummary = financeSummary
    ? {
        goodsCostYen: financeSummary.goodsCostYen,
        transportCostYen: financeSummary.transportCostYen,
        postageCostYen: financeSummary.postageCostYen,
        otherCostYen: financeSummary.otherCostYen,
        totalCostYen: financeSummary.totalCostYen,
        wangCostYen: financeSummary.wangCostYen ?? loadedSummary.wangCostYen,
        longCostYen: financeSummary.longCostYen ?? loadedSummary.longCostYen,
        wang: financeSummary.wang ?? loadedSummary.wang,
        long: financeSummary.long ?? loadedSummary.long,
      }
    : {
        ...loadedSummary,
        totalCostYen:
          loadedSummary.totalCostYen > 0
            ? loadedSummary.totalCostYen
            : authoritativeTotal,
      };

  const activeCategoryBreakdown: LedgerCostBreakdown =
    payerFilter === "wang"
      ? {
          goodsCostYen: summary.wang.goods,
          transportCostYen: summary.wang.transport,
          postageCostYen: summary.wang.postage,
          otherCostYen: summary.wang.other,
          totalCostYen: summary.wang.total,
        }
      : payerFilter === "long"
        ? {
            goodsCostYen: summary.long.goods,
            transportCostYen: summary.long.transport,
            postageCostYen: summary.long.postage,
            otherCostYen: summary.long.other,
            totalCostYen: summary.long.total,
          }
        : summary;

  const anomalyCount = bundles.filter(
    (bundle) => bundleAnomaly(bundle) !== null,
  ).length;
  const visibleBundles = bundles.filter(
    (bundle) =>
      bundleMatchesFilter(bundle, ledgerFilter) &&
      bundleMatchesPayer(bundle, payerFilter) &&
      bundleMatchesQuery(bundle, ledgerQuery),
  );
  const filtering =
    ledgerFilter !== "all" ||
    payerFilter !== "all" ||
    ledgerQuery.trim() !== "";
  const visibleTotal = visibleBundles.reduce(
    (sum, bundle) => sum + bundle.totalPurchaseAmount,
    0,
  );
  const heroTotalFormatted = fmtYen(summary.totalCostYen);
  const wangFormatted = fmtYen(summary.wangCostYen);
  const longFormatted = fmtYen(summary.longCostYen);

  const renderExpandedMembers = (
    bundle: TBundle,
    bundlePlatform: string | null,
  ) => (
    <div className="grid gap-1.5">
      {bundle.purchases.map((purchase) => {
        const category = ledgerCategory(purchase, bundlePlatform);
        const isCost = isCostCategory(category);
        const item = purchase.item;
        const title = itemDisplayTitle(item, "zh");
        const platformLabel = displayPlatformLabel(purchase, bundlePlatform);
        const firstImage = item.images?.[0]?.url;

        return (
          <div
            key={purchase.id}
            data-entry-kind={isCost ? "cost" : "goods"}
            data-cost-category={isCost ? category : undefined}
            className="flex min-w-0 items-start justify-between gap-2 rounded-xl bg-white px-2.5 py-2 ring-1 ring-black/[0.06]"
          >
            <div className="min-w-0 flex-1">
              {isCost ? (
                <p className="break-words text-xs font-semibold leading-5 text-[#1d1d1f]">
                  {title}
                </p>
              ) : (
                <button
                  type="button"
                  onClick={() => onOpenItem(item)}
                  className="w-full min-w-0 break-words text-left text-xs font-semibold leading-5 text-[#005bb5] hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0071e3]"
                >
                  {title}
                </button>
              )}
              <p className="mt-0.5 text-[11px] text-[#52525b]">
                {isCost
                  ? platformLabel &&
                    platformLabel !== LEDGER_CATEGORY_LABELS[category]
                    ? `${LEDGER_CATEGORY_LABELS[category]} · ${platformLabel}`
                    : LEDGER_CATEGORY_LABELS[category]
                  : platformLabel}
                {purchase.amountAllocated === false
                  ? " · 计入打包总价"
                  : bundle.purchases.length > 1
                    ? ` · ${fmtYen(purchase.purchaseAmount)}`
                    : ""}
              </p>
              {purchase.note && (
                <p className="mt-1 whitespace-pre-wrap text-[11px] leading-4 text-[#52525b]">
                  {purchase.note}
                </p>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {!isCost && firstImage && (
                <button
                  type="button"
                  onClick={() => onOpenImages(item)}
                  aria-label={`查看${title}的图片`}
                  className="inline-flex min-h-11 items-center gap-1 whitespace-nowrap rounded-lg bg-[#f4f4f5] px-2.5 text-[11px] font-semibold text-[#1d1d1f] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0071e3]"
                >
                  <PhotoIcon className="h-3.5 w-3.5" />
                  图集
                </button>
              )}
              {purchase.receipts.map((receipt, index) => (
                <button
                  key={receipt.id}
                  type="button"
                  onClick={() => onViewReceipt(purchase, receipt.id)}
                  title={receipt.fileName}
                  className="inline-flex min-h-11 items-center gap-1 whitespace-nowrap rounded-lg bg-[#f4f4f5] px-2.5 text-[11px] font-semibold text-[#1d1d1f] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0071e3]"
                >
                  <PhotoIcon className="h-3.5 w-3.5" />
                  凭证{purchase.receipts.length > 1 ? index + 1 : ""}
                </button>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );

  const renderLedgerRow = (bundle: TBundle) => {
    const first = bundle.purchases[0];
    const multiCount = bundle.purchases.length;
    const anomaly = bundleAnomaly(bundle);
    const expanded = expandedBundleId === bundle.id;
    const pureCost = isPureCostBundle(bundle);
    const primaryCategory = bundlePrimaryCategory(bundle);
    const bundlePlatform = bundle.inventoryOrder?.platform ?? null;
    const payer = normalizePurchasePayer(bundle.payer);
    const isLong = payer === "long";

    const firstTitle = first
      ? itemDisplayTitle(first.item, "zh")
      : bundle.note?.trim() || "未命名记录";
    const rowTitle =
      multiCount > 1 ? `${firstTitle} 等 ${multiCount} 件` : firstTitle;

    const firstPlatform = first
      ? displayPlatformLabel(first, bundlePlatform)
      : bundlePlatform || LEDGER_CATEGORY_LABELS[primaryCategory];
    const metaLabel = pureCost
      ? LEDGER_CATEGORY_LABELS[primaryCategory]
      : firstPlatform;
    const firstImage = !pureCost ? first?.item.images?.[0]?.url : undefined;

    return (
      <article
        key={bundle.id}
        data-testid="ledger-row"
        data-entry-kind={pureCost ? "cost" : "goods"}
        data-cost-category={pureCost ? primaryCategory : undefined}
        data-payer={payer}
        className={`purchase-history-row min-w-0 transition-colors ${
          isLong
            ? "border-l-[3px] border-l-[#0d9488] bg-[#f0fdfa]/65"
            : "bg-white"
        }`}
      >
        <button
          type="button"
          aria-expanded={expanded}
          data-testid={`ledger-row-toggle-${bundle.id}`}
          onClick={() => setExpandedBundleId(expanded ? null : bundle.id)}
          className={`flex min-h-[60px] w-full min-w-0 items-center gap-2.5 px-3 py-2.5 text-left transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[#0071e3] ${
            isLong ? "hover:bg-[#f0fdfa]" : "hover:bg-[#f4f4f5]/60"
          }`}
        >
          {pureCost && isCostCategory(primaryCategory) ? (
            <span
              aria-hidden="true"
              className={`grid h-10 w-10 shrink-0 place-items-center rounded-xl ${COST_ICON_STYLE[primaryCategory as Exclude<LedgerCategory, "goods">]}`}
            >
              <CostCategoryIcon
                category={primaryCategory as Exclude<LedgerCategory, "goods">}
                className="h-4 w-4"
              />
            </span>
          ) : firstImage ? (
            <img
              src={firstImage}
              alt=""
              loading="lazy"
              width={40}
              height={40}
              className="h-10 w-10 shrink-0 rounded-xl object-cover ring-1 ring-black/[0.06]"
            />
          ) : (
            <span
              aria-hidden="true"
              className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-[#f4f4f5] text-[#52525b]"
            >
              <GoodsIcon className="h-4 w-4" />
            </span>
          )}

          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="min-w-0 flex-1 truncate text-[14px] font-semibold leading-5 text-[#1d1d1f]">
                {rowTitle}
              </span>
              {anomaly && (
                <span className="shrink-0 whitespace-nowrap rounded-full bg-[#fef3c7] px-1.5 py-0.5 text-[10px] font-bold leading-none text-[#8a5200]">
                  {anomaly}
                </span>
              )}
            </span>
            <span className="mt-1 flex min-w-0 items-center gap-1.5 text-[11px] leading-4 text-[#52525b]">
              <time className="shrink-0 tabular-nums">
                {fmtShortDate(bundle.purchasedAt)}
              </time>
              <span aria-hidden="true">·</span>
              <span className="min-w-0 truncate">{metaLabel}</span>
              <span
                data-testid="ledger-row-payer-badge"
                className={`shrink-0 whitespace-nowrap rounded px-1.5 py-0.5 text-[10px] font-bold leading-none ${
                  isLong
                    ? "bg-[#ccfbf1] text-[#115e59]"
                    : "bg-[#f4f4f5] text-[#3f3f46]"
                }`}
              >
                {PAYER_LABELS[payer]}
              </span>
            </span>
          </span>

          <span className="shrink-0 pl-1 text-right">
            <strong
              className={`block whitespace-nowrap font-mono text-[15px] font-bold leading-5 tabular-nums ${
                anomaly && bundle.totalPurchaseAmount === 0
                  ? "text-[#52525b] line-through decoration-[#d97706] decoration-2"
                  : "text-[#1d1d1f]"
              }`}
            >
              {fmtYen(bundle.totalPurchaseAmount)}
            </strong>
            {exchangeRate != null && (
              <span className="mt-0.5 block whitespace-nowrap font-mono text-[11px] leading-4 tabular-nums text-[#52525b]">
                {fmtCny(bundle.totalPurchaseAmount, exchangeRate)}
              </span>
            )}
          </span>
        </button>

        {expanded && (
          <div
            data-testid={`ledger-row-detail-${bundle.id}`}
            className="grid gap-2.5 border-t border-black/[0.06] bg-[#fafafa] px-3 py-3 text-xs"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#52525b]">
              <span>
                支出人：
                <strong
                  className={
                    isLong
                      ? "font-bold text-[#115e59]"
                      : "font-semibold text-[#1d1d1f]"
                  }
                >
                  {PAYER_LABELS[payer]}
                </strong>
              </span>
              <time className="tabular-nums">{fmtDate(bundle.purchasedAt)}</time>
            </div>

            {bundle.purchases.length > 0 &&
              renderExpandedMembers(bundle, bundlePlatform)}

            {bundle.note ? (
              <p className="whitespace-pre-wrap rounded-xl bg-white px-3 py-2 text-xs leading-5 text-[#3f3f46] ring-1 ring-black/[0.06]">
                备注：{bundle.note}
              </p>
            ) : (
              <p className="text-[11px] text-[#52525b]">无备注</p>
            )}

            <div className="flex flex-wrap items-center justify-end gap-2">
              {!pureCost && first && multiCount === 1 && (
                <button
                  type="button"
                  onClick={() => onOpenItem(first.item)}
                  className="inline-flex min-h-11 items-center whitespace-nowrap rounded-xl bg-white px-3 text-xs font-semibold text-[#005bb5] ring-1 ring-black/10 hover:bg-[#f4f4f5] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0071e3]"
                >
                  查看商品
                </button>
              )}
              <button
                type="button"
                onClick={() => onEditBundle(bundle)}
                className="inline-flex min-h-11 items-center gap-1.5 whitespace-nowrap rounded-xl bg-white px-3 text-xs font-semibold text-[#1d1d1f] ring-1 ring-black/10 hover:bg-[#f4f4f5] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0071e3]"
              >
                <EditIcon className="h-4 w-4" />
                编辑 / 改支出人
              </button>
              <button
                type="button"
                onClick={() => onOpenHistory(bundle)}
                className="inline-flex min-h-11 items-center gap-1.5 whitespace-nowrap rounded-xl bg-transparent px-3 text-xs font-semibold text-[#3f3f46] hover:bg-black/5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0071e3]"
              >
                <HistoryIcon className="h-4 w-4" />
                变更历史
              </button>
            </div>
          </div>
        )}
      </article>
    );
  };

  return (
    <section
      aria-labelledby="purchase-records-title"
      className="ios-surface workspace-surface mb-4 rounded-[24px] border border-black/[0.06] bg-white p-3.5 shadow-[0_10px_30px_rgba(0,0,0,0.06)] sm:p-5"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-baseline gap-2">
          <h2
            id="purchase-records-title"
            className="font-heading whitespace-nowrap text-lg font-bold text-[#1d1d1f]"
          >
            购买记录
          </h2>
          <span className="truncate text-xs tabular-nums text-[#52525b]">
            {bundleCount} 笔
            {bundles.length < bundleCount
              ? ` · 已载 ${bundles.length}`
              : ""}
          </span>
        </div>
        {onOpenManualRegistration && (
          <button
            type="button"
            onClick={() => onOpenManualRegistration("transport")}
            className="min-h-11 shrink-0 whitespace-nowrap rounded-full bg-[#101014] px-3.5 text-xs font-semibold text-white transition-colors hover:bg-[#27272a] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0071e3]"
          >
            记一笔成本
          </button>
        )}
      </div>

      {/* Compact dark summary brick: 1 total row + 王/龙 toggle bricks + 1-line category bar */}
      <div
        className="mt-2.5 rounded-[20px] bg-[#101014] p-3.5 text-white"
        data-testid="ledger-summary-brick"
      >
        <div className="flex items-baseline justify-between gap-2">
          <div className="flex min-w-0 items-baseline gap-2">
            <span className="whitespace-nowrap text-xs font-semibold text-[#b8b8c2]">
              总投入
            </span>
            <strong
              data-testid="ledger-total-cost"
              className={`whitespace-nowrap font-mono font-bold tabular-nums text-white ${amountSizeClass(heroTotalFormatted, true)}`}
            >
              {heroTotalFormatted}
            </strong>
          </div>
          {exchangeRate != null && (
            <span className="shrink-0 whitespace-nowrap font-mono text-[11px] tabular-nums text-[#b8b8c2]">
              {fmtCny(summary.totalCostYen, exchangeRate)}
            </span>
          )}
        </div>

        <div
          className="mt-2.5 grid grid-cols-2 gap-2"
          role="group"
          aria-label="按支出人切换汇总"
        >
          <button
            type="button"
            aria-pressed={payerFilter === "wang"}
            data-testid="ledger-payer-wang"
            onClick={() =>
              setPayerFilter(payerFilter === "wang" ? "all" : "wang")
            }
            className={`min-h-11 min-w-0 rounded-xl px-3 py-2 text-left transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2997ff] ${
              payerFilter === "wang"
                ? "bg-white text-[#101014]"
                : "bg-white/[0.08] text-white hover:bg-white/[0.14]"
            }`}
          >
            <span
              className={`block whitespace-nowrap text-[11px] font-semibold ${
                payerFilter === "wang" ? "text-[#3f3f46]" : "text-[#c4c4cc]"
              }`}
            >
              王支出
            </span>
            <strong
              className={`mt-0.5 block whitespace-nowrap font-mono font-bold tabular-nums ${amountSizeClass(wangFormatted)}`}
            >
              {wangFormatted}
            </strong>
          </button>

          <button
            type="button"
            aria-pressed={payerFilter === "long"}
            data-testid="ledger-payer-long"
            onClick={() =>
              setPayerFilter(payerFilter === "long" ? "all" : "long")
            }
            className={`min-h-11 min-w-0 rounded-xl px-3 py-2 text-left transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2997ff] ${
              payerFilter === "long"
                ? "bg-[#ccfbf1] text-[#115e59]"
                : "bg-white/[0.08] text-white hover:bg-white/[0.14]"
            }`}
          >
            <span
              className={`flex items-center gap-1.5 whitespace-nowrap text-[11px] font-semibold ${
                payerFilter === "long" ? "text-[#115e59]" : "text-[#5eead4]"
              }`}
            >
              <span
                aria-hidden="true"
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                  payerFilter === "long" ? "bg-[#0f766e]" : "bg-[#2dd4bf]"
                }`}
              />
              龙支出
            </span>
            <strong
              className={`mt-0.5 block whitespace-nowrap font-mono font-bold tabular-nums ${amountSizeClass(longFormatted)}`}
            >
              {longFormatted}
            </strong>
          </button>
        </div>

        <div
          data-testid="ledger-category-strip"
          aria-label="分类小计"
          className="mt-2.5 grid grid-cols-2 gap-x-3 gap-y-1 border-t border-white/10 pt-2 text-[11px] font-medium tabular-nums text-[#d4d4d8] sm:grid-cols-4"
        >
          <span
            data-testid="ledger-summary-goods"
            className="truncate whitespace-nowrap"
          >
            商品 {fmtYen(activeCategoryBreakdown.goodsCostYen)}
          </span>
          <span
            data-testid="ledger-summary-transport"
            className="truncate whitespace-nowrap"
          >
            路费 {fmtYen(activeCategoryBreakdown.transportCostYen)}
          </span>
          <span
            data-testid="ledger-summary-shipping"
            className="truncate whitespace-nowrap"
          >
            邮费 {fmtYen(activeCategoryBreakdown.postageCostYen)}
          </span>
          <span
            data-testid="ledger-summary-other-cost"
            className="truncate whitespace-nowrap"
          >
            其他 {fmtYen(activeCategoryBreakdown.otherCostYen)}
          </span>
        </div>

        <p className="mt-1.5 text-[11px] leading-4 text-[#b8b8c2]">
          总投入 = 王 + 龙（{payerFilter === "all" ? "当前看全部" : `当前只看${PAYER_LABELS[payerFilter]}`}，分类小计同步联动）。
        </p>
      </div>

      {/* Compact search + plain type/payer filter bars */}
      <div className="mt-3 grid gap-2">
        <input
          type="search"
          value={ledgerQuery}
          onChange={(event) => setLedgerQuery(event.target.value)}
          placeholder="搜商品名、平台、支出人或备注"
          aria-label="搜索购买记录"
          className="min-h-11 w-full rounded-xl border border-black/10 bg-[#f4f4f5] px-3 text-sm text-[#1d1d1f] placeholder:text-[#52525b] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0071e3]"
        />

        <div className="grid gap-1.5">
          <div
            className="grid grid-cols-4 gap-1.5 overflow-x-auto"
            role="group"
            aria-label="购买记录筛选"
          >
            {(
              [
                ["all", "全部"],
                ["goods", "商品"],
                ["cost", "成本"],
                [
                  "anomaly",
                  anomalyCount > 0 ? `待核对 ${anomalyCount}` : "待核对",
                ],
              ] as [LedgerFilter, string][]
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                aria-pressed={ledgerFilter === value}
                onClick={() => setLedgerFilter(value)}
                className={`min-h-11 shrink-0 whitespace-nowrap rounded-full px-2 text-xs font-semibold transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0071e3] ${
                  ledgerFilter === value
                    ? "bg-[#101014] text-white"
                    : "bg-[#f4f4f5] text-[#3f3f46] hover:bg-[#e4e4e7]"
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="flex items-center justify-between gap-2">
            <span className="whitespace-nowrap text-[11px] font-semibold text-[#52525b]">
              支出人
            </span>
            <div
              className="grid flex-1 grid-cols-3 gap-1 rounded-full bg-[#f4f4f5] p-0.5"
              role="group"
              aria-label="按支出人筛选"
            >
              {(["all", ...PURCHASE_PAYERS] as PayerFilter[]).map((value) => {
                const active = payerFilter === value;
                const label = value === "all" ? "全员" : PAYER_LABELS[value];
                return (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={active}
                    data-testid={`ledger-filter-payer-${value}`}
                    onClick={() => setPayerFilter(value)}
                    className={`min-h-11 min-w-[44px] whitespace-nowrap rounded-full px-3 text-xs font-semibold transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0071e3] ${
                      active
                        ? value === "long"
                          ? "bg-[#0f766e] text-white"
                          : "bg-[#101014] text-white"
                        : "text-[#3f3f46] hover:text-[#1d1d1f]"
                    }`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {filtering && (
          <p className="px-1 text-xs tabular-nums text-[#52525b]">
            筛选结果 {visibleBundles.length} 笔 · 合计 {fmtYen(visibleTotal)}
          </p>
        )}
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
          description="登记商品或路费、邮费等成本后，会按月份流水展示在这里。"
        />
      ) : (
        <div className="purchase-history-list mt-3 grid min-w-0 grid-cols-1 gap-3">
          {filtering && visibleBundles.length === 0 && (
            <p
              role="status"
              className="rounded-2xl bg-[#f4f4f5] px-4 py-6 text-center text-sm text-[#52525b]"
            >
              当前条件下没有记录。换个筛选条件或关键词试试。
            </p>
          )}

          {groupBundlesByMonth(visibleBundles).map((group) => (
            <section
              key={group.key}
              aria-label={group.label}
              className="grid min-w-0 grid-cols-1 gap-1.5"
            >
              <div className="flex items-baseline justify-between gap-3 px-1 pt-1">
                <h3 className="whitespace-nowrap text-xs font-bold text-[#1d1d1f]">
                  {group.label}
                </h3>
                <span className="whitespace-nowrap font-mono text-xs font-semibold tabular-nums text-[#52525b]">
                  小计 {fmtYen(group.subtotal)}
                </span>
              </div>
              <div className="min-w-0 overflow-hidden rounded-[18px] border border-black/[0.07] bg-white divide-y divide-black/[0.06]">
                {group.bundles.map(renderLedgerRow)}
              </div>
            </section>
          ))}

          {standalonePurchases.length > 0 && (
            <section className="grid min-w-0 gap-1.5">
              <div className="flex items-baseline justify-between gap-3 px-1 pt-1">
                <h3 className="text-xs font-bold text-[#1d1d1f]">
                  旧版单件记录
                </h3>
                <span className="font-mono text-xs font-semibold tabular-nums text-[#52525b]">
                  小计 {fmtYen(standaloneTotal)}
                </span>
              </div>
              <div className="min-w-0 overflow-hidden rounded-[18px] border border-black/[0.07] bg-white divide-y divide-black/[0.06]">
                {standalonePurchases.map((purchase) => {
                  const title = itemDisplayTitle(purchase.item, "zh");
                  return (
                    <button
                      key={purchase.id}
                      type="button"
                      onClick={() => onOpenItem(purchase.item)}
                      className="flex min-h-[60px] w-full items-center justify-between gap-3 px-3 py-2.5 text-left hover:bg-[#f4f4f5]/60"
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[14px] font-semibold text-[#1d1d1f]">
                          {title}
                        </span>
                        <span className="mt-0.5 block text-[11px] text-[#52525b]">
                          {fmtShortDate(purchase.purchasedAt)} ·{" "}
                          {displayPlatformLabel(purchase)}
                        </span>
                      </span>
                      <strong className="shrink-0 font-mono text-[15px] font-bold tabular-nums text-[#1d1d1f]">
                        {fmtYen(purchase.purchaseAmount)}
                      </strong>
                    </button>
                  );
                })}
              </div>
            </section>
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
