import React from "react";
import {
  fmtListingPrice,
  fmtYen,
  isLocalPickupListing,
  localPickupLocation,
} from "../../lib/listing-display";
import { listingCostSummary } from "../../lib/listing-cost";
import { yahooFleamarketDiscount } from "../../lib/yahoo-discount";
import type { ProductCardItem } from "./product-card-item";

/** Whole-yuan CNY estimate: no decimals, no mid-number wrap. */
function fmtCnyWhole(yen: number, rate: number) {
  return `约 ${Math.round(yen * rate).toLocaleString("zh-CN")}元`;
}

/**
 * Price block: two fixed rows and nothing else. The price row is the
 * total label plus the hero amount (0-yen listings show "免费" instead
 * of ¥0); the meta row underneath prefers local-pickup location for
 * Jimoty listings, then the Yahoo flea-market target, and otherwise
 * shows the total's CNY estimate. Without an exchange rate (and without
 * pickup info) the meta row stays empty but keeps its slot height, so
 * the block is the same shape on every card.
 */
export function ProductCardPrice({
  item,
  exchangeRate,
}: {
  item: ProductCardItem;
  exchangeRate?: number;
}) {
  const cost = listingCostSummary(item);
  const discount = yahooFleamarketDiscount(item.source.key, item.priceCurrent);
  const localPickup = isLocalPickupListing(item);
  const location = localPickup ? localPickupLocation(item) : "";
  const isFree =
    item.priceCurrent === 0 &&
    (item.shippingFee == null || item.shippingFee === 0);
  const hasRate =
    exchangeRate != null && Number.isFinite(exchangeRate) && exchangeRate > 0;

  let meta = "";
  if (localPickup) {
    const pickupText = location ? `自取 · ${location}` : "本地自取";
    meta =
      !isFree && hasRate && cost.total != null
        ? `${pickupText} · ${fmtCnyWhole(cost.total, exchangeRate)}`
        : pickupText;
  } else if (isFree) {
    meta = "免费送出";
  } else if (hasRate) {
    meta = discount
      ? `目标 ${fmtYen(discount.targetYen)} · ${fmtCnyWhole(discount.targetYen, exchangeRate)}`
      : cost.total != null
        ? fmtCnyWhole(cost.total, exchangeRate)
        : "";
  }

  const priceLabel = isFree
    ? localPickup
      ? "自取"
      : "价格"
    : cost.label;
  const priceText = isFree ? fmtListingPrice(0) : fmtYen(cost.total);

  return (
    <div className="product-card-market product-card-decision mt-2">
      <dl>
        <div className="product-card-total product-card-price-slot flex h-[var(--product-card-price-height,32px)] flex-nowrap items-baseline gap-2 overflow-hidden">
          <dt className="shrink-0">{priceLabel}</dt>
          <dd
            className={`shrink-0 tabular-nums ${isFree ? "product-card-price-free text-[#15803d]" : ""}`}
          >
            {priceText}
          </dd>
        </div>
      </dl>
      <p
        className="product-card-meta h-[var(--product-card-meta-height,20px)] overflow-hidden text-ellipsis whitespace-nowrap text-[11px] tabular-nums text-meta"
        title={localPickup && location ? `本地自取 · ${location}` : undefined}
      >
        {meta}
      </p>
    </div>
  );
}
