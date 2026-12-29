// K11: Six-Channel Price & Sold-Event Audit (E1-E4 Stratification,
// Observed / LastActive / FirstSold / EventTime Separation, Unknown Preservation,
// and Old-vs-New 30d/90d Sample Bias Comparison).

export type AuditedChannelKey =
  | "mercari"
  | "yahoo_auctions"
  | "yahoo_fleamarket"
  | "rakuma"
  | "jimoty"
  | "surugaya";

export type PriceEvidenceTier = "E1" | "E2" | "E3" | "E4";

export type PriceSemanticKind =
  | "confirmed_winning_bid"
  | "confirmed_fixed_sale"
  | "sold_last_visible_price"
  | "sold_estimated_total"
  | "active_direct_ask"
  | "active_auction_bid"
  | "active_buy_now_price"
  | "local_pickup_zero"
  | "withdrawn_or_relisted"
  | "scrape_failure_or_unavailable"
  | "unknown";

export type ShippingFeeBasis =
  | "seller_included"
  | "fixed_known"
  | "buyer_cod"
  | "calculated_or_conditional"
  | "local_pickup_zero"
  | "local_pickup_travel_unknown"
  | "unknown";

export type EventTimePrecision = "exact" | "interval" | "unknown";

export type PriceEventAuditConfig = {
  enabled: boolean;
  shadowMode: boolean;
};

function parseBoolEnv(
  env: Record<string, string | undefined>,
  name: string,
  fallback: boolean,
): boolean {
  const raw = env[name]?.trim().toLowerCase();
  if (raw === "true" || raw === "1" || raw === "on") return true;
  if (raw === "false" || raw === "0" || raw === "off") return false;
  return fallback;
}

export function priceEventAuditConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): PriceEventAuditConfig {
  return {
    enabled: parseBoolEnv(env, "PRICE_EVENT_AUDIT_ENABLED", true),
    shadowMode: parseBoolEnv(env, "PRICE_EVENT_AUDIT_SHADOW", true),
  };
}

export interface ChannelAuditSpec {
  channelKey: AuditedChannelKey;
  displayName: string;
  statusMapping: {
    activeSignals: string[];
    explicitSoldSignals: string[];
    withdrawnOrEndedSignals: string[];
    scrapeFailureSignals: string[];
    knownAmbiguities: string[];
  };
  priceMapping: {
    primaryField: string;
    extraPriceFields: string[];
    zeroYenSemantics: string;
    estimatedTotalRisk: string;
  };
  dateMapping: {
    listedAtSource: string;
    soldEventTimeSource: string;
    hasExactSoldTime: boolean;
    intervalFallbackRule: string;
  };
  shippingMapping: {
    includedSignals: string[];
    codOrBuyerPaidSignals: string[];
    extraFeeNotes: string;
  };
  evidenceSamples: Array<{
    scenario: string;
    rawSnippet: string;
    expectedTier: PriceEvidenceTier;
    expectedPriceSemantic: PriceSemanticKind;
    expectedFeeBasis: ShippingFeeBasis;
  }>;
}

/**
 * Audited six-channel status / price / date / shipping specification derived
 * directly from the repository's live crawler adapters in `workers/crawlers/src/adapters/`.
 */
export const SIX_CHANNEL_PRICE_EVENT_SPEC: Readonly<
  Record<AuditedChannelKey, ChannelAuditSpec>
> = Object.freeze({
  mercari: {
    channelKey: "mercari",
    displayName: "Mercari",
    statusMapping: {
      activeSignals: [
        "search API: status === 'ITEM_STATUS_ON_SALE'",
        "JSON-LD offers.availability === InStock",
      ],
      explicitSoldSignals: [
        "search API: status === 'ITEM_STATUS_SOLD_OUT' | 'ITEM_STATUS_TRADING'",
        "UI chrome: SOLD / 売り切れ / 購入されました",
        "JSON-LD offers.availability === SoldOut",
      ],
      withdrawnOrEndedSignals: [
        "search API: status === 'ITEM_STATUS_STOP' (paused/withdrawn)",
        "UI chrome: この商品は削除されました / 公開を停止しています",
        "HTTP 404/410 without explicit sold badge (must be E4, not E1/E2!)",
      ],
      scrapeFailureSignals: [
        "NoPublicPriceError (shell/challenge page)",
        "HTTP 403/429/5xx / timeout / unexpected redirect",
      ],
      knownAmbiguities: [
        "Old refreshStatus mapped HTTP 404/410 to status='sold'; audited layer maps 404/410 without sold signal to E4.",
        "Mercari public pages do not expose exact purchase timestamp; sold time is an interval [lastActiveAt, firstSoldAt].",
      ],
    },
    priceMapping: {
      primaryField: "priceCurrent (API value.price / meta product:price:amount / JSON-LD offers.price)",
      extraPriceFields: ["auction.bidCount", "auction.endAt"],
      zeroYenSemantics: "Not expected on Mercari; 0 price with missing meta treated as parse error / E4.",
      estimatedTotalRisk: "When shippingPayerId='1' (着払い) or shippingFee is null, priceTotalEst = priceCurrent + 0 understates landed cost.",
    },
    dateMapping: {
      listedAtSource: "API created (unix seconds) or HTML <time datetime>",
      soldEventTimeSource: "Not exposed publicly on item HTML/search payload",
      hasExactSoldTime: false,
      intervalFallbackRule: "Store [lastActiveAt, firstSoldAt]; mark boundaryUncertain if window cutoff falls inside interval.",
    },
    shippingMapping: {
      includedSignals: ["shippingPayerId === '2'", "送料込み(出品者負担)", "送料無料"],
      codOrBuyerPaidSignals: ["shippingPayerId === '1'", "着払い(購入者負担)"],
      extraFeeNotes: "Unknown shipping must stay null/unknown; never default to 0.",
    },
    evidenceSamples: [
      {
        scenario: "Mercari sold-out with seller-included shipping (no exact sold time)",
        rawSnippet: "status=ITEM_STATUS_SOLD_OUT, price=8500, shippingPayerId='2'",
        expectedTier: "E2",
        expectedPriceSemantic: "sold_last_visible_price",
        expectedFeeBasis: "seller_included",
      },
      {
        scenario: "Mercari HTTP 404 withdrawal",
        rawSnippet: "HTTP 404 on refreshStatus without SOLD badge",
        expectedTier: "E4",
        expectedPriceSemantic: "withdrawn_or_relisted",
        expectedFeeBasis: "unknown",
      },
    ],
  },
  yahoo_auctions: {
    channelKey: "yahoo_auctions",
    displayName: "Yahoo!オークション",
    statusMapping: {
      activeSignals: ["JSON-LD availability === InStock", "auctionEndAt > now"],
      explicitSoldSignals: [
        "UI chrome: 落札されました / 落札価格 with bidCount >= 1",
        "Ended auction with verified winning bid & bidCount >= 1",
      ],
      withdrawnOrEndedSignals: [
        "このオークションは終了しました with bidCount === 0 (unsold expiry)",
        "出品取り消し / 早期終了(入札0) / HTTP 404/410",
      ],
      scrapeFailureSignals: ["HTTP 429/5xx / timeout / robots refusal / redirect"],
      knownAmbiguities: [
        "Old adapter collapsed both won (落札) and unsold-expired (終了) into status='ended'.",
        "Active auction priceCurrent is only current bid (lower bound), separate from 即決価格 (buyNowPrice).",
      ],
    },
    priceMapping: {
      primaryField: "priceCurrent (JSON-LD offers.price / current bid or winning bid)",
      extraPriceFields: ["buyNowPrice (即決価格)", "startPrice (開始価格)", "winningBidPrice (落札価格)", "bidCount"],
      zeroYenSemantics: "1円スタート is an active auction lower bound (E3), never a 1-yen sold comp.",
      estimatedTotalRisk: "Shipping is frequently 落札者負担 / regional calculated; priceTotalEst omits unknown shipping.",
    },
    dateMapping: {
      listedAtSource: "HTML <time datetime> when present",
      soldEventTimeSource: "offers.priceValidUntil / explicit auction end timestamp when won",
      hasExactSoldTime: true,
      intervalFallbackRule: "Use auctionEndAt / explicit close time when won; fallback to [lastActiveAt, firstSoldAt] if missing.",
    },
    shippingMapping: {
      includedSignals: ["送料無料", "出品者負担"],
      codOrBuyerPaidSignals: ["落札者負担", "着払い", "地域別送料"],
      extraFeeNotes: "Store auctions may add consumption tax (税込 vs 税抜); preserve unknown when ambiguous.",
    },
    evidenceSamples: [
      {
        scenario: "Yahoo Auctions confirmed winning bid with close timestamp and known shipping",
        rawSnippet: "落札されました 落札価格 ¥12,800 入札14件 送料 ¥750 終了日時 2026-12-20T12:00:00Z",
        expectedTier: "E1",
        expectedPriceSemantic: "confirmed_winning_bid",
        expectedFeeBasis: "fixed_known",
      },
      {
        scenario: "Yahoo Auctions active auction with 即決価格",
        rawSnippet: "現在 ¥1,000 即決 ¥15,000 入札3件 残り2日",
        expectedTier: "E3",
        expectedPriceSemantic: "active_auction_bid",
        expectedFeeBasis: "unknown",
      },
    ],
  },
  yahoo_fleamarket: {
    channelKey: "yahoo_fleamarket",
    displayName: "Yahoo!フリマ",
    statusMapping: {
      activeSignals: ["__NEXT_DATA__ item.status === 'OPEN' && isPurchased !== true"],
      explicitSoldSignals: [
        "isPurchased === true",
        "item.status in ['SOLD', 'SOLD_OUT', 'PURCHASED', 'TRADING', 'COMPLETED']",
        "UI chrome: 売り切れ / 購入されました",
      ],
      withdrawnOrEndedSignals: [
        "item.status in ['CLOSE', 'CLOSED', 'DELETED', 'REMOVED', 'STOPPED']",
        "HTTP 404/410 without sold signal",
      ],
      scrapeFailureSignals: ["HTTP 429 / 5xx / timeout / __NEXT_DATA__ id mismatch"],
      knownAmbiguities: [
        "updateDate may reflect price edit or status change, not guaranteed purchase timestamp.",
        "HTTP 404/410 in old refreshStatus mapped to 'sold'; audited layer classifies as E4.",
      ],
    },
    priceMapping: {
      primaryField: "priceCurrent (__NEXT_DATA__ item.price)",
      extraPriceFields: ["offerCount (値下げ相談件数 — actual negotiated price may differ!)"],
      zeroYenSemantics: "Not applicable.",
      estimatedTotalRisk: "Platform is all-free-shipping (全品送料無料), so shippingFee=0 is verified; however accepted price-reduction offers (価格の相談) may not always be reflected if observed before edit.",
    },
    dateMapping: {
      listedAtSource: "item.createDate ?? item.openDate",
      soldEventTimeSource: "No guaranteed purchase timestamp; use [lastActiveAt, firstSoldAt]",
      hasExactSoldTime: false,
      intervalFallbackRule: "Use [lastActiveAt, firstSoldAt]; mark boundaryUncertain if window cutoff falls inside interval.",
    },
    shippingMapping: {
      includedSignals: ["Platform policy: Yahoo!フリマは全品送料無料・匿名配送 (shippingFee = 0)"],
      codOrBuyerPaidSignals: [],
      extraFeeNotes: "Shipping is reliably seller-included (0 JPY).",
    },
    evidenceSamples: [
      {
        scenario: "Yahoo Fleamarket purchased listing",
        rawSnippet: "status='SOLD', isPurchased=true, price=6800, 全品送料無料",
        expectedTier: "E2",
        expectedPriceSemantic: "sold_last_visible_price",
        expectedFeeBasis: "seller_included",
      },
    ],
  },
  rakuma: {
    channelKey: "rakuma",
    displayName: "ラクマ",
    statusMapping: {
      activeSignals: ["JSON-LD offers.availability includes 'InStock' and no sold wording"],
      explicitSoldSignals: [
        "JSON-LD offers.availability includes 'SoldOut' or 'OutOfStock'",
        "Body/badge: 売り切れ / SOLD OUT / 購入申請できません",
      ],
      withdrawnOrEndedSignals: [
        "JSON-LD offers.availability includes 'Discontinued'",
        "HTTP 404/410 without explicit sold signal (must be E4)",
      ],
      scrapeFailureSignals: ["Missing title/price without terminal marker / HTTP 403/429/5xx"],
      knownAmbiguities: [
        "Old detail parser treated ANY non-InStock page as 'sold'; missing/unknown availability must stay unknown/E4.",
        "Rakuma does not expose listedAt or soldAt timestamps in current detail HTML.",
      ],
    },
    priceMapping: {
      primaryField: "priceCurrent (JSON-LD offers.price / meta product:price:amount)",
      extraPriceFields: [],
      zeroYenSemantics: "Not applicable.",
      estimatedTotalRisk: "Table row 配送料の負担 may be 着払い(購入者負担); priceTotalEst=priceCurrent+0 understates cost.",
    },
    dateMapping: {
      listedAtSource: "Not exposed in current HTML parser (unknown)",
      soldEventTimeSource: "Not exposed publicly; interval [lastActiveAt, firstSoldAt]",
      hasExactSoldTime: false,
      intervalFallbackRule: "Always record [lastActiveAt, firstSoldAt] and preserve unknown listedAt.",
    },
    shippingMapping: {
      includedSignals: ["配送料の負担: 送料込(出品者負担)", "送料無料"],
      codOrBuyerPaidSignals: ["配送料の負担: 着払い(購入者負担)", "送料別"],
      extraFeeNotes: "Unknown shipping stays null/unknown.",
    },
    evidenceSamples: [
      {
        scenario: "Rakuma sold listing with buyer COD shipping",
        rawSnippet: "availability=SoldOut, price=4500, 配送料の負担=着払い(購入者負担)",
        expectedTier: "E2",
        expectedPriceSemantic: "sold_estimated_total",
        expectedFeeBasis: "buyer_cod",
      },
    ],
  },
  jimoty: {
    channelKey: "jimoty",
    displayName: "ジモティー",
    statusMapping: {
      activeSignals: ["article.closed !== true && !destroyed && no 受付終了 wording"],
      explicitSoldSignals: [
        "article.closed === true / 受付終了 (NOTE: indicates closed posting, NOT verified monetary settlement!)",
      ],
      withdrawnOrEndedSignals: [
        "article.destroyed === true / この投稿は削除されました / HTTP 404/410",
        "受付終了 on ¥0 無料 local-pickup post (E4 for monetary comps!)",
      ],
      scrapeFailureSignals: ["HTTP 403/429/5xx / missing title & price without closed flag"],
      knownAmbiguities: [
        "Jimoty '無料' parses as priceCurrent=0 with local_pickup. Mixing ¥0 free giveaways into sold medians crashes market prices!",
        "受付終了 can mean given away, withdrawn, or handed over offline with unverified cash price; never E1.",
      ],
    },
    priceMapping: {
      primaryField: "priceCurrent (article.par_category_items.price / important_field; '無料' -> 0)",
      extraPriceFields: ["shippingStatus='local_pickup'"],
      zeroYenSemantics: "¥0 無料 = free local pickup giveaway (local_pickup_zero), excluded from monetary sold comps!",
      estimatedTotalRisk: "Travel/pickup cost is local and unknown; never assume 0 JPY transport cost.",
    },
    dateMapping: {
      listedAtSource: "article.created_at",
      soldEventTimeSource: "article.updated_at is only an upper-bound edit signal; use [lastActiveAt, firstSoldAt]",
      hasExactSoldTime: false,
      intervalFallbackRule: "Use [lastActiveAt, firstSoldAt]; never treat updated_at as guaranteed cash settlement time.",
    },
    shippingMapping: {
      includedSignals: [],
      codOrBuyerPaidSignals: ["受け渡し場所 / 直接引取 (local_pickup; travel cost unknown)"],
      extraFeeNotes: "Never export personal addresses; travel cost added strictly locally in K12.",
    },
    evidenceSamples: [
      {
        scenario: "Jimoty ¥0 free local pickup closed",
        rawSnippet: "price=無料(0), closed=true, 受付終了, shippingStatus='local_pickup'",
        expectedTier: "E4",
        expectedPriceSemantic: "local_pickup_zero",
        expectedFeeBasis: "local_pickup_zero",
      },
    ],
  },
  surugaya: {
    channelKey: "surugaya",
    displayName: "駿河屋",
    statusMapping: {
      activeSignals: ["Catalogue card present with price and no 品切れ/在庫なし badge"],
      explicitSoldSignals: [
        "Catalogue card badge: 品切れ / 在庫なし / 在庫切れ / 売り切れ (store stockout — NOT verified individual C2C transaction price!)",
      ],
      withdrawnOrEndedSignals: [
        "Catalogue lookup returns 404 or 'not in stock' (store delisted/stockout -> E4, not E1!)",
      ],
      scrapeFailureSignals: ["Detail URL 403 / search 429/5xx / timeout"],
      knownAmbiguities: [
        "Surugaya detail pages return 403; only catalogue search cards are parsed.",
        "Store out-of-stock / catalogue disappearance may reflect store inventory rotation or price change, not confirmed customer purchase.",
      ],
    },
    priceMapping: {
      primaryField: "priceCurrent (.price_teika strong / .text-red strong)",
      extraPriceFields: ["commerceFeeText (通信販売手数料)", "marketplace (tenpo_cd)"],
      zeroYenSemantics: "Not applicable.",
      estimatedTotalRisk: "Orders under 999 JPY or marketplace stores add shipping & 通信販売手数料; priceTotalEst omits unknown fees.",
    },
    dateMapping: {
      listedAtSource: "releaseText is product release date (発売日), NOT listing date! listedAt stays unknown.",
      soldEventTimeSource: "No exact sale time exposed; interval [lastActiveAt, firstSoldAt]",
      hasExactSoldTime: false,
      intervalFallbackRule: "Preserve listedAt=null/unknown; use [lastActiveAt, firstSoldAt] for stockout observation.",
    },
    shippingMapping: {
      includedSignals: ["999円以上は送料無料 (when priceCurrent >= 999 and non-marketplace)"],
      codOrBuyerPaidSignals: ["送料別 / 通信販売手数料 / マーケットプレイス店舗送料"],
      extraFeeNotes: "Do not treat conditional free shipping as 0 when price < 999 or marketplace store.",
    },
    evidenceSamples: [
      {
        scenario: "Surugaya catalogue 404 / not-in-stock disappearance",
        rawSnippet: "Surugaya item 602012345 is not in stock (catalogue search 404)",
        expectedTier: "E4",
        expectedPriceSemantic: "withdrawn_or_relisted",
        expectedFeeBasis: "unknown",
      },
    ],
  },
});

export interface PriceEventAuditInput {
  itemId?: string;
  productId?: string | null;
  sourceKey: string;
  status: string;
  listingType?: string | null;
  priceCurrent: number | null | undefined;
  shippingFee?: number | null;
  priceTotalEst?: number | null;
  buyNowPrice?: number | null;
  startPrice?: number | null;
  winningBidPrice?: number | null;
  bidCount?: number | null;
  detectedAt?: Date | string | null;
  observedAt?: Date | string | null;
  lastActiveAt?: Date | string | null;
  firstSoldAt?: Date | string | null;
  explicitEventAt?: Date | string | null;
  auctionEndAt?: Date | string | null;
  shippingStatus?: string | null;
  shippingText?: string | null;
  statusSignal?: string | null;
  scrapeFailed?: boolean;
  scrapeErrorCode?: string | null;
  withdrawnOrRelisted?: boolean;
  httpStatus?: number | null;
  isLocalPickup?: boolean;
  physicalUnitGroupId?: string | null;
  conditionGrade?: string | null;
  productLine?: string | null;
  releaseEdition?: string | null;
  excludeFromCompleteComps?: boolean;
}

export interface PriceEventAuditRecord {
  contractVersion: "k11-v1";
  sourceKey: string;
  evidenceTier: PriceEvidenceTier;
  priceSemantic: PriceSemanticKind;
  feeBasis: ShippingFeeBasis;
  comparablePriceJpy: number | null;
  basePriceJpy: number | null;
  shippingFeeJpy: number | null;
  buyNowPriceJpy: number | null;
  estimatedTotalJpy: number | null;
  isEstimatedTotalOnly: boolean;
  /** Four strictly separated timestamps (never conflated!) */
  observedAt: string | null;
  lastActiveAt: string | null;
  firstSoldAt: string | null;
  eventTime: {
    precision: EventTimePrecision;
    exactAt: string | null;
    intervalStartAt: string | null;
    intervalEndAt: string | null;
  };
  eligibleForSoldComps: boolean;
  eligibleForE1Stats: boolean;
  eligibleForE2Stats: boolean;
  reasons: string[];
  unknownFields: string[];
}

function toIso(value: Date | string | null | undefined): string | null {
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function finiteNonNeg(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

export function resolveShippingFeeBasis(input: {
  sourceKey: string;
  priceCurrent: number | null;
  shippingFee?: number | null;
  shippingStatus?: string | null;
  shippingText?: string | null;
  isLocalPickup?: boolean;
}): {
  feeBasis: ShippingFeeBasis;
  shippingFeeJpy: number | null;
  isShippingVerified: boolean;
} {
  const shippingFee = finiteNonNeg(input.shippingFee);
  const statusLower = (input.shippingStatus ?? "").trim().toLowerCase();
  const text = (input.shippingText ?? "").normalize("NFKC");

  if (
    input.isLocalPickup ||
    input.sourceKey === "jimoty" ||
    statusLower === "local_pickup" ||
    /引取限定|引き取り限定|直接引取|手渡し限定/u.test(text)
  ) {
    if (input.priceCurrent === 0) {
      return {
        feeBasis: "local_pickup_zero",
        shippingFeeJpy: null,
        isShippingVerified: false,
      };
    }
    return {
      feeBasis: "local_pickup_travel_unknown",
      shippingFeeJpy: null,
      isShippingVerified: false,
    };
  }

  if (
    statusLower === "cod" ||
    statusLower === "buyer_cod" ||
    statusLower === "buyer_paid" ||
    /着払い|購入者負担|落札者負担|送料別/u.test(text)
  ) {
    return {
      feeBasis: "buyer_cod",
      shippingFeeJpy: shippingFee != null && shippingFee > 0 ? shippingFee : null,
      isShippingVerified: false,
    };
  }

  if (
    statusLower === "calculated" ||
    /地域|配送先|都道府県|円以上.*送料無料|通信販売手数料/u.test(text)
  ) {
    if (shippingFee === 0 && input.sourceKey === "surugaya" && (input.priceCurrent ?? 0) >= 999) {
      return {
        feeBasis: "seller_included",
        shippingFeeJpy: 0,
        isShippingVerified: true,
      };
    }
    return {
      feeBasis: "calculated_or_conditional",
      shippingFeeJpy: shippingFee,
      isShippingVerified: false,
    };
  }

  if (
    shippingFee === 0 ||
    statusLower === "free" ||
    statusLower === "seller_included" ||
    /送料込み|送料無料|出品者負担/u.test(text)
  ) {
    return {
      feeBasis: "seller_included",
      shippingFeeJpy: 0,
      isShippingVerified: true,
    };
  }

  if (shippingFee != null && shippingFee > 0) {
    return {
      feeBasis: "fixed_known",
      shippingFeeJpy: shippingFee,
      isShippingVerified: true,
    };
  }

  return {
    feeBasis: "unknown",
    shippingFeeJpy: null,
    isShippingVerified: false,
  };
}

/**
 * Classifies one listing observation into E1-E4 while keeping observedAt,
 * lastActiveAt, firstSoldAt, and eventTime strictly separate and preserving
 * unknown values.
 */
export function classifyPriceAndSaleEvent(
  input: PriceEventAuditInput,
): PriceEventAuditRecord {
  const basePriceJpy = finiteNonNeg(input.priceCurrent);
  const buyNowPriceJpy = finiteNonNeg(input.buyNowPrice);
  const winningBidJpy = finiteNonNeg(input.winningBidPrice);
  const estimatedTotalJpy = finiteNonNeg(input.priceTotalEst);
  const observedAt = toIso(input.observedAt ?? input.detectedAt);
  const lastActiveAt = toIso(input.lastActiveAt);
  const firstSoldAt = toIso(input.firstSoldAt);
  const explicitEventAt = toIso(input.explicitEventAt);
  const auctionEndAt = toIso(input.auctionEndAt);

  const ship = resolveShippingFeeBasis({
    sourceKey: input.sourceKey,
    priceCurrent: basePriceJpy,
    shippingFee: input.shippingFee,
    shippingStatus: input.shippingStatus,
    shippingText: input.shippingText,
    isLocalPickup: input.isLocalPickup,
  });

  const reasons: string[] = [];
  const unknownFields: string[] = [];
  if (ship.feeBasis === "unknown") unknownFields.push("shippingFee");
  if (basePriceJpy == null) unknownFields.push("priceCurrent");

  const comparablePriceJpy =
    basePriceJpy != null && ship.isShippingVerified && ship.shippingFeeJpy != null
      ? basePriceJpy + ship.shippingFeeJpy
      : null;

  const isEstimatedTotalOnly =
    comparablePriceJpy == null &&
    (estimatedTotalJpy != null || basePriceJpy != null);

  // 1. E4: Scrape failure / 403 / 429 / 5xx / timeout / NoPublicPrice -> NEVER sold!
  if (
    input.scrapeFailed ||
    (input.httpStatus != null &&
      (input.httpStatus === 403 ||
        input.httpStatus === 408 ||
        input.httpStatus === 429 ||
        input.httpStatus >= 500))
  ) {
    reasons.push(
      `抓取失败或受限 (${input.scrapeErrorCode ?? input.httpStatus ?? "scrape_error"})，归入 E4，不计成交`,
    );
    return {
      contractVersion: "k11-v1",
      sourceKey: input.sourceKey,
      evidenceTier: "E4",
      priceSemantic: "scrape_failure_or_unavailable",
      feeBasis: ship.feeBasis,
      comparablePriceJpy: null,
      basePriceJpy,
      shippingFeeJpy: ship.shippingFeeJpy,
      buyNowPriceJpy,
      estimatedTotalJpy,
      isEstimatedTotalOnly,
      observedAt,
      lastActiveAt,
      firstSoldAt: null,
      eventTime: {
        precision: "unknown",
        exactAt: null,
        intervalStartAt: null,
        intervalEndAt: null,
      },
      eligibleForSoldComps: false,
      eligibleForE1Stats: false,
      eligibleForE2Stats: false,
      reasons,
      unknownFields: [...new Set([...unknownFields, "status", "eventTime"])],
    };
  }

  // 2. E4: Withdrawn / relisted / 404 or 410 disappearance without explicit sold badge / Surugaya stockout 404
  const signal = (input.statusSignal ?? "").toLowerCase();
  const isHttpGoneWithoutSold =
    (input.httpStatus === 404 || input.httpStatus === 410) &&
    !/sold|売り切れ|落札|purchased|trading/.test(signal);
  const isWithdrawnSignal =
    input.withdrawnOrRelisted === true ||
    /stop|withdrawn|deleted|removed|cancelled|取り消し|公開停止|削除|not_in_stock|relist/.test(
      signal,
    ) ||
    isHttpGoneWithoutSold;

  if (isWithdrawnSignal) {
    reasons.push("撤回/删除/404消失/重挂，无明确成交证据，归入 E4");
    return {
      contractVersion: "k11-v1",
      sourceKey: input.sourceKey,
      evidenceTier: "E4",
      priceSemantic: "withdrawn_or_relisted",
      feeBasis: ship.feeBasis,
      comparablePriceJpy: null,
      basePriceJpy,
      shippingFeeJpy: ship.shippingFeeJpy,
      buyNowPriceJpy,
      estimatedTotalJpy,
      isEstimatedTotalOnly,
      observedAt,
      lastActiveAt,
      firstSoldAt: null,
      eventTime: {
        precision: "unknown",
        exactAt: null,
        intervalStartAt: lastActiveAt,
        intervalEndAt: firstSoldAt,
      },
      eligibleForSoldComps: false,
      eligibleForE1Stats: false,
      eligibleForE2Stats: false,
      reasons,
      unknownFields: [...new Set([...unknownFields, "eventTime"])],
    };
  }

  // 3. E4: Jimoty ¥0 free local pickup giveaway (never monetary sold comp!)
  if (ship.feeBasis === "local_pickup_zero") {
    reasons.push("零元免费自取（ジモティー無料），不计入付费成交样本，归入 E4");
    return {
      contractVersion: "k11-v1",
      sourceKey: input.sourceKey,
      evidenceTier: "E4",
      priceSemantic: "local_pickup_zero",
      feeBasis: "local_pickup_zero",
      comparablePriceJpy: null,
      basePriceJpy: 0,
      shippingFeeJpy: null,
      buyNowPriceJpy: null,
      estimatedTotalJpy,
      isEstimatedTotalOnly: true,
      observedAt,
      lastActiveAt,
      firstSoldAt,
      eventTime:
        explicitEventAt != null
          ? {
              precision: "exact",
              exactAt: explicitEventAt,
              intervalStartAt: null,
              intervalEndAt: null,
            }
          : lastActiveAt || firstSoldAt
            ? {
                precision: "interval",
                exactAt: null,
                intervalStartAt: lastActiveAt,
                intervalEndAt: firstSoldAt,
              }
            : {
                precision: "unknown",
                exactAt: null,
                intervalStartAt: null,
                intervalEndAt: null,
              },
      eligibleForSoldComps: false,
      eligibleForE1Stats: false,
      eligibleForE2Stats: false,
      reasons,
      unknownFields: [...new Set([...unknownFields, "pickupTravelCost"])],
    };
  }

  // 4. E3: Active / reserved / ongoing auction (with 即決 separated from current bid!)
  const normalizedStatus = (input.status ?? "unknown").toLowerCase();
  if (normalizedStatus === "active" || normalizedStatus === "reserved") {
    const isAuction = input.listingType === "auction";
    const semantic: PriceSemanticKind = isAuction
      ? buyNowPriceJpy != null && (input.bidCount ?? 0) === 0 && basePriceJpy === buyNowPriceJpy
        ? "active_buy_now_price"
        : "active_auction_bid"
      : "active_direct_ask";
    if (isAuction) {
      reasons.push(
        buyNowPriceJpy != null
          ? `未结束拍卖（当前价与即决价 ¥${buyNowPriceJpy} 分开记录），归入 E3`
          : "未结束拍卖（当前竞价仅作下限），归入 E3，不作已售样本",
      );
    } else {
      reasons.push("在售挂牌价，归入 E3，仅作替代品参考，不作已售样本");
    }
    return {
      contractVersion: "k11-v1",
      sourceKey: input.sourceKey,
      evidenceTier: "E3",
      priceSemantic: semantic,
      feeBasis: ship.feeBasis,
      comparablePriceJpy: isAuction ? null : comparablePriceJpy,
      basePriceJpy,
      shippingFeeJpy: ship.shippingFeeJpy,
      buyNowPriceJpy,
      estimatedTotalJpy,
      isEstimatedTotalOnly,
      observedAt,
      lastActiveAt: lastActiveAt ?? observedAt,
      firstSoldAt: null,
      eventTime: {
        precision: "unknown",
        exactAt: null,
        intervalStartAt: null,
        intervalEndAt: null,
      },
      eligibleForSoldComps: false,
      eligibleForE1Stats: false,
      eligibleForE2Stats: false,
      reasons,
      unknownFields,
    };
  }

  // 5. Yahoo Auctions ended with 0 bids or unknown bid count -> E4 (expired unsold!)
  if (
    input.sourceKey === "yahoo_auctions" &&
    normalizedStatus === "ended" &&
    !/落札|won/.test(signal) &&
    (input.bidCount == null || input.bidCount <= 0)
  ) {
    reasons.push("拍卖结束但无明确中标/出价记录（可能流拍或撤拍），归入 E4");
    return {
      contractVersion: "k11-v1",
      sourceKey: input.sourceKey,
      evidenceTier: "E4",
      priceSemantic: "withdrawn_or_relisted",
      feeBasis: ship.feeBasis,
      comparablePriceJpy: null,
      basePriceJpy,
      shippingFeeJpy: ship.shippingFeeJpy,
      buyNowPriceJpy,
      estimatedTotalJpy,
      isEstimatedTotalOnly,
      observedAt,
      lastActiveAt,
      firstSoldAt: null,
      eventTime: {
        precision: auctionEndAt ? "exact" : "unknown",
        exactAt: auctionEndAt,
        intervalStartAt: lastActiveAt,
        intervalEndAt: firstSoldAt,
      },
      eligibleForSoldComps: false,
      eligibleForE1Stats: false,
      eligibleForE2Stats: false,
      reasons,
      unknownFields: [...new Set([...unknownFields, "winningBid"])],
    };
  }

  // 6. Unknown status stays unknown (E4, never forced to sold!)
  if (normalizedStatus === "unknown") {
    reasons.push("状态未知，保留 unknown 并归入 E4，不推断成交");
    return {
      contractVersion: "k11-v1",
      sourceKey: input.sourceKey,
      evidenceTier: "E4",
      priceSemantic: "unknown",
      feeBasis: ship.feeBasis,
      comparablePriceJpy: null,
      basePriceJpy,
      shippingFeeJpy: ship.shippingFeeJpy,
      buyNowPriceJpy,
      estimatedTotalJpy,
      isEstimatedTotalOnly,
      observedAt,
      lastActiveAt,
      firstSoldAt: null,
      eventTime: {
        precision: "unknown",
        exactAt: null,
        intervalStartAt: null,
        intervalEndAt: null,
      },
      eligibleForSoldComps: false,
      eligibleForE1Stats: false,
      eligibleForE2Stats: false,
      reasons,
      unknownFields: [...new Set([...unknownFields, "status", "eventTime"])],
    };
  }

  // 7. Confirmed sold / winning bid -> E1 vs E2!
  const isAuctionWon =
    input.sourceKey === "yahoo_auctions" &&
    (winningBidJpy != null ||
      /落札|won/.test(signal) ||
      (normalizedStatus === "ended" && (input.bidCount ?? 0) >= 1));

  const exactSoldTime =
    explicitEventAt ?? (isAuctionWon ? auctionEndAt : null);

  const hasExactEventTime = exactSoldTime != null;
  const eventTime: PriceEventAuditRecord["eventTime"] = hasExactEventTime
    ? {
        precision: "exact",
        exactAt: exactSoldTime,
        intervalStartAt: null,
        intervalEndAt: null,
      }
    : lastActiveAt != null || firstSoldAt != null
      ? {
          precision: "interval",
          exactAt: null,
          intervalStartAt: lastActiveAt,
          intervalEndAt: firstSoldAt,
        }
      : {
          precision: "unknown",
          exactAt: null,
          intervalStartAt: null,
          intervalEndAt: null,
        };

  if (!hasExactEventTime) {
    unknownFields.push("exactSoldTime");
  }

  // Jimoty closed paid post or Surugaya stockout are NOT E1 confirmed settlements
  const platformAllowsE1 =
    input.sourceKey !== "jimoty" && input.sourceKey !== "surugaya";

  // E1 requires: explicit winning bid or explicit platform-confirmed sale price
  // + exact event time + positive price (and not merely an unverified estimated total)
  const effectiveSoldBase = winningBidJpy ?? basePriceJpy;
  const isExplicitTransactionPrice =
    isAuctionWon || /explicit_sold_price|confirmed_sale/.test(signal);

  if (
    platformAllowsE1 &&
    isExplicitTransactionPrice &&
    hasExactEventTime &&
    effectiveSoldBase != null &&
    effectiveSoldBase > 0
  ) {
    reasons.push(
      isAuctionWon
        ? "明确落札金额且有精确结束时间，归入 E1"
        : "平台明确成交价且有精确成交时间，归入 E1",
    );
    if (!ship.isShippingVerified) {
      reasons.push(`运费口径为 ${ship.feeBasis}（另行标注，不与包邮混淆）`);
    }
    return {
      contractVersion: "k11-v1",
      sourceKey: input.sourceKey,
      evidenceTier: "E1",
      priceSemantic: isAuctionWon
        ? "confirmed_winning_bid"
        : "confirmed_fixed_sale",
      feeBasis: ship.feeBasis,
      comparablePriceJpy:
        ship.isShippingVerified && ship.shippingFeeJpy != null
          ? effectiveSoldBase + ship.shippingFeeJpy
          : null,
      basePriceJpy: effectiveSoldBase,
      shippingFeeJpy: ship.shippingFeeJpy,
      buyNowPriceJpy,
      estimatedTotalJpy,
      isEstimatedTotalOnly: !ship.isShippingVerified,
      observedAt,
      lastActiveAt,
      firstSoldAt: firstSoldAt ?? exactSoldTime,
      eventTime,
      eligibleForSoldComps: true,
      eligibleForE1Stats: true,
      eligibleForE2Stats: false,
      reasons,
      unknownFields: [...new Set(unknownFields)],
    };
  }

  // Otherwise E2: explicit sold mark, but only last visible price / estimated total
  // OR missing exact sold timestamp (interval stored instead of fabricated exact time)
  const semantic: PriceSemanticKind =
    !ship.isShippingVerified || comparablePriceJpy == null
      ? "sold_estimated_total"
      : "sold_last_visible_price";
  reasons.push(
    hasExactEventTime
      ? "明确已售标记，按售出时可见价/估计总额归入 E2"
      : "明确已售但无确切售出时间，仅保留 [lastActiveAt, firstSoldAt] 区间并归入 E2",
  );
  if (!ship.isShippingVerified) {
    reasons.push(`运费口径 ${ship.feeBasis}，不冒充含邮实付成交价`);
  }

  return {
    contractVersion: "k11-v1",
    sourceKey: input.sourceKey,
    evidenceTier: "E2",
    priceSemantic: semantic,
    feeBasis: ship.feeBasis,
    comparablePriceJpy,
    basePriceJpy,
    shippingFeeJpy: ship.shippingFeeJpy,
    buyNowPriceJpy,
    estimatedTotalJpy,
    isEstimatedTotalOnly,
    observedAt,
    lastActiveAt,
    firstSoldAt,
    eventTime,
    eligibleForSoldComps: true,
    eligibleForE1Stats: false,
    eligibleForE2Stats: true,
    reasons,
    unknownFields: [...new Set(unknownFields)],
  };
}

/**
 * Merges previous timeline state with a fresh status-refresh observation:
 * - `observedAt` keeps earliest discovery timestamp.
 * - `lastActiveAt` advances whenever the listing is verified active.
 * - `firstSoldAt` stamps the FIRST verified sold observation and is never overwritten.
 * - Scrape failures preserve existing `lastActiveAt` / `firstSoldAt` and never set `firstSoldAt`.
 */
export function mergePriceEventTimeline(
  previous: Partial<PriceEventAuditRecord> | null | undefined,
  incoming: PriceEventAuditInput,
  checkedAt: Date = new Date(),
): PriceEventAuditRecord {
  const checkedIso = checkedAt.toISOString();
  const observedAt =
    previous?.observedAt ??
    toIso(incoming.observedAt ?? incoming.detectedAt) ??
    checkedIso;

  let lastActiveAt = previous?.lastActiveAt ?? toIso(incoming.lastActiveAt);
  let firstSoldAt = previous?.firstSoldAt ?? toIso(incoming.firstSoldAt);

  if (!incoming.scrapeFailed) {
    const statusLower = (incoming.status ?? "unknown").toLowerCase();
    if (statusLower === "active" || statusLower === "reserved") {
      lastActiveAt = checkedIso;
    } else if (
      (statusLower === "sold" ||
        (statusLower === "ended" &&
          incoming.sourceKey === "yahoo_auctions" &&
          (incoming.bidCount ?? 0) >= 1)) &&
      !incoming.withdrawnOrRelisted &&
      !(
        (incoming.httpStatus === 404 || incoming.httpStatus === 410) &&
        !/sold|売り切れ|落札|purchased/.test((incoming.statusSignal ?? "").toLowerCase())
      )
    ) {
      if (!firstSoldAt) firstSoldAt = checkedIso;
    }
  }

  return classifyPriceAndSaleEvent({
    ...incoming,
    observedAt,
    lastActiveAt,
    firstSoldAt,
  });
}

export interface SoldBiasSampleItem {
  id: string;
  productId: string;
  status: string;
  needsReview: boolean;
  priceTotalEst: number;
  detectedAt: Date | string;
  audit: PriceEventAuditRecord;
  physicalUnitGroupId?: string | null;
}

export interface WindowBiasComparison {
  windowDays: 30 | 90;
  asOf: string;
  oldLogic: {
    sampleCount: number;
    medianPriceJpy: number | null;
  };
  newLogic: {
    e1Count: number;
    e2ExactOrInsideCount: number;
    e2BoundaryUncertainCount: number;
    e2UpperBoundCount: number;
    droppedE4Count: number;
    dedupedPhysicalUnitCount: number;
    rescuedLateSoldCount: number;
    e1MedianPriceJpy: number | null;
    e2MedianPriceJpy: number | null;
    combinedSoldMedianPriceJpy: number | null;
  };
  bias: {
    sampleCountDelta: number;
    medianBiasJpy: number | null;
    medianBiasPct: number | null;
  };
}

function medianInt(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? Math.round(sorted[mid]!)
    : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

/**
 * K11: Compares the legacy `tokuprice-export.py` 30d/90d statistics logic
 * (`status='sold'`, `needsReview=false`, `detectedAt >= cutoff`, `priceTotalEst`)
 * against the audited E1/E2 event-time + physical-unit deduplicated logic.
 */
export function compareOldVsNewSoldWindowBias(
  items: readonly SoldBiasSampleItem[],
  options: {
    asOf?: Date;
    windowDays: 30 | 90;
  },
): WindowBiasComparison {
  const asOf = options.asOf ?? new Date();
  const asOfMs = asOf.getTime();
  const cutoffMs = asOfMs - options.windowDays * 86_400_000;

  // Legacy logic (mirrors scripts/tokuprice-export.py):
  const oldSelected = items.filter((item) => {
    const detectedMs = new Date(item.detectedAt).getTime();
    return (
      item.status === "sold" &&
      !item.needsReview &&
      Number.isFinite(detectedMs) &&
      detectedMs >= cutoffMs &&
      detectedMs <= asOfMs
    );
  });
  const oldMedian = medianInt(oldSelected.map((i) => i.priceTotalEst));

  // New audited logic:
  let droppedE4Count = 0;
  let dedupedPhysicalUnitCount = 0;
  let rescuedLateSoldCount = 0;
  let e2BoundaryUncertainCount = 0;

  const seenPhysicalGroups = new Set<string>();
  const e1Prices: number[] = [];
  const e2InsidePrices: number[] = [];

  for (const item of items) {
    const audit = item.audit;
    if (audit.evidenceTier === "E4") {
      if (item.status === "sold") droppedE4Count += 1;
      continue;
    }
    if (audit.evidenceTier === "E3") continue;

    // Deduplicate physical unit group
    const groupKey = item.physicalUnitGroupId ?? item.id;
    if (seenPhysicalGroups.has(groupKey)) {
      dedupedPhysicalUnitCount += 1;
      continue;
    }

    const detectedMs = new Date(item.detectedAt).getTime();
    const ev = audit.eventTime;
    const price =
      audit.comparablePriceJpy ?? audit.basePriceJpy ?? item.priceTotalEst;
    if (price == null || !Number.isFinite(price) || price <= 0) continue;

    if (ev.precision === "exact" && ev.exactAt) {
      const eventMs = Date.parse(ev.exactAt);
      if (eventMs < cutoffMs || eventMs > asOfMs) continue;
      seenPhysicalGroups.add(groupKey);
      if (Number.isFinite(detectedMs) && detectedMs < cutoffMs) {
        rescuedLateSoldCount += 1;
      }
      if (audit.evidenceTier === "E1") e1Prices.push(price);
      else e2InsidePrices.push(price);
    } else if (ev.precision === "interval") {
      const startMs = ev.intervalStartAt ? Date.parse(ev.intervalStartAt) : null;
      const endMs = ev.intervalEndAt ? Date.parse(ev.intervalEndAt) : null;
      // Entirely before window or entirely after asOf -> exclude
      if (endMs != null && endMs < cutoffMs) continue;
      if (startMs != null && startMs > asOfMs) continue;
      // Strictly inside window: startMs >= cutoffMs && (endMs == null || endMs <= asOfMs)
      const strictlyInside =
        startMs != null &&
        startMs >= cutoffMs &&
        endMs != null &&
        endMs <= asOfMs;
      if (strictlyInside) {
        seenPhysicalGroups.add(groupKey);
        if (Number.isFinite(detectedMs) && detectedMs < cutoffMs) {
          rescuedLateSoldCount += 1;
        }
        e2InsidePrices.push(price);
      } else {
        // Interval straddles window cutoff or lacks start/end bound -> boundary uncertain!
        seenPhysicalGroups.add(groupKey);
        e2BoundaryUncertainCount += 1;
      }
    }
  }

  const e1Median = medianInt(e1Prices);
  const e2Median = medianInt(e2InsidePrices);
  const combinedPrices = [...e1Prices, ...e2InsidePrices];
  const combinedMedian = medianInt(combinedPrices);
  const referenceNewMedian = e1Median ?? combinedMedian;

  const medianBiasJpy =
    oldMedian != null && referenceNewMedian != null
      ? oldMedian - referenceNewMedian
      : null;
  const medianBiasPct =
    medianBiasJpy != null && referenceNewMedian != null && referenceNewMedian > 0
      ? Math.round((medianBiasJpy / referenceNewMedian) * 1000) / 10
      : null;

  return {
    windowDays: options.windowDays,
    asOf: asOf.toISOString(),
    oldLogic: {
      sampleCount: oldSelected.length,
      medianPriceJpy: oldMedian,
    },
    newLogic: {
      e1Count: e1Prices.length,
      e2ExactOrInsideCount: e2InsidePrices.length,
      e2BoundaryUncertainCount,
      e2UpperBoundCount: e2InsidePrices.length + e2BoundaryUncertainCount,
      droppedE4Count,
      dedupedPhysicalUnitCount,
      rescuedLateSoldCount,
      e1MedianPriceJpy: e1Median,
      e2MedianPriceJpy: e2Median,
      combinedSoldMedianPriceJpy: combinedMedian,
    },
    bias: {
      sampleCountDelta: oldSelected.length - combinedPrices.length,
      medianBiasJpy,
      medianBiasPct,
    },
  };
}
