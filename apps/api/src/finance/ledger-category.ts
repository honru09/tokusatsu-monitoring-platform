/**
 * Server-side 4-category cost classifier for finance/summary.
 *
 * Kept in strict parity with apps/web/src/lib/purchase-ledger.ts so API
 * summary figures and the web ledger classify every purchase member under
 * the exact same rules:
 * - "goods": known goods marketplaces & off-catalog goods
 * - "transport": 路费 / 交通费 aliases
 * - "shipping": 邮费 / 运费 aliases (exported as postageCostYen in API)
 * - "other-cost": explicit cost/fee labels AND any unknown/empty platform
 */

export type LedgerCategory = "goods" | "transport" | "shipping" | "other-cost";
export type PurchasePayer = "wang" | "long";

export type FinanceLedgerMember = {
  purchaseAmount: number;
  amountAllocated?: boolean;
  platform?: string | null;
  item: {
    sourceData?: unknown;
    source?: { key?: string | null; displayName?: string | null } | null;
  };
};

export type FinanceLedgerBundle = {
  totalPurchaseAmount: number;
  payer?: string | null;
  inventoryOrder?: { platform?: string | null } | null;
  purchases: FinanceLedgerMember[];
};

export type FinanceCostBreakdown = {
  goodsCostYen: number;
  transportCostYen: number;
  postageCostYen: number;
  otherCostYen: number;
  totalCostYen: number;
};

export type FinancePayerBreakdown = {
  goods: number;
  transport: number;
  postage: number;
  other: number;
  total: number;
};

export type FinanceSummaryBreakdown = FinanceCostBreakdown & {
  wangCostYen: number;
  longCostYen: number;
  wang: FinancePayerBreakdown;
  long: FinancePayerBreakdown;
};

export function normalizePurchasePayer(
  value: string | null | undefined,
): PurchasePayer {
  return value === "long" ? "long" : "wang";
}

const TRANSPORT_PATTERN =
  /路费|交通|车费|电车|地铁|公交|打车|出租车|油费|过路费|停车费|通行费|交通費|電車|運賃|移動費|駐車|transport|transit|commute|travel[\s_-]*fee|fare|taxi|parking/i;

const SHIPPING_PATTERN =
  /邮费|运费|快递|寄送|返送|转运|托运|物流|送料|郵送|宅配|postage|shipping|freight|delivery|courier|\bems\b|\bdhl\b|\bfedex\b|\bups\b|yamato|sagawa|jp[\s_-]*post/i;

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

export function isExplicitCostPlatform(
  platform: string | null | undefined,
): boolean {
  return matchExplicitCostCategory(normalizePlatformText(platform)) !== null;
}

export function isPureCostMembers(
  members: readonly FinanceLedgerMember[],
  bundlePlatform?: string | null,
): boolean {
  if (members.length === 0) {
    return isExplicitCostPlatform(bundlePlatform);
  }
  return members.every(
    (member) => classifyPurchaseMember(member, bundlePlatform) !== "goods",
  );
}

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

export function classifyPurchaseMember(
  member: FinanceLedgerMember,
  bundlePlatform?: string | null,
): LedgerCategory {
  const directPlatform = normalizePlatformText(member.platform);
  if (directPlatform) return classifyPlatform(directPlatform);

  const sourceKey = normalizePlatformText(member.item.source?.key);
  const sourceDisplay = normalizePlatformText(member.item.source?.displayName);
  const sourceDataPlatform = readSourceDataPlatform(member.item.sourceData);

  if (sourceKey.toLowerCase() === "manual_purchase") {
    if (sourceDataPlatform) return classifyPlatform(sourceDataPlatform);
    const inheritedBundlePlatform = normalizePlatformText(bundlePlatform);
    if (inheritedBundlePlatform) return classifyPlatform(inheritedBundlePlatform);
    return "goods";
  }

  if (sourceDataPlatform) return classifyPlatform(sourceDataPlatform);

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

function accumulateBundleCosts(
  bundle: FinanceLedgerBundle,
  totals: Record<LedgerCategory, number>,
) {
  const bundleTotal = bundle.totalPurchaseAmount;
  const bundlePlatform = bundle.inventoryOrder?.platform ?? null;

  if (bundle.purchases.length === 0) {
    totals[classifyPlatform(bundlePlatform)] += bundleTotal;
    return;
  }

  const memberEntries = bundle.purchases.map((member) => ({
    category: classifyPurchaseMember(member, bundlePlatform),
    amount: member.amountAllocated === false ? 0 : member.purchaseAmount,
    allocated: member.amountAllocated !== false,
  }));
  const allAllocated = memberEntries.every((entry) => entry.allocated);
  const allocatedSum = memberEntries.reduce(
    (sum, entry) => sum + entry.amount,
    0,
  );

  if (allAllocated && (allocatedSum > 0 || bundleTotal === 0)) {
    for (const entry of memberEntries) {
      totals[entry.category] += entry.amount;
    }
    const delta = bundleTotal - allocatedSum;
    if (delta !== 0) {
      const primary =
        memberEntries.find((entry) => entry.category === "goods")?.category ??
        memberEntries[0]!.category;
      totals[primary] += delta;
    }
    return;
  }

  const uniqueCategories = new Set(memberEntries.map((entry) => entry.category));
  if (uniqueCategories.size === 1) {
    totals[memberEntries[0]!.category] += bundleTotal;
  } else {
    const base = Math.trunc(bundleTotal / memberEntries.length);
    let remainder = bundleTotal - base * memberEntries.length;
    for (const entry of memberEntries) {
      const extra = remainder !== 0 ? Math.sign(remainder) : 0;
      remainder -= extra;
      totals[entry.category] += base + extra;
    }
  }
}

export function summarizeFinanceCosts(
  bundles: readonly FinanceLedgerBundle[],
): FinanceCostBreakdown {
  const totals: Record<LedgerCategory, number> = {
    goods: 0,
    transport: 0,
    shipping: 0,
    "other-cost": 0,
  };
  let totalCostYen = 0;

  for (const bundle of bundles) {
    totalCostYen += bundle.totalPurchaseAmount;
    accumulateBundleCosts(bundle, totals);
  }

  return {
    goodsCostYen: totals.goods,
    transportCostYen: totals.transport,
    postageCostYen: totals.shipping,
    otherCostYen: totals["other-cost"],
    totalCostYen,
  };
}

export function summarizeFinanceCostsByPayer(
  bundles: readonly FinanceLedgerBundle[],
): FinanceSummaryBreakdown {
  const byPayer: Record<PurchasePayer, Record<LedgerCategory, number>> = {
    wang: { goods: 0, transport: 0, shipping: 0, "other-cost": 0 },
    long: { goods: 0, transport: 0, shipping: 0, "other-cost": 0 },
  };
  const payerTotals: Record<PurchasePayer, number> = { wang: 0, long: 0 };

  for (const bundle of bundles) {
    const payer = normalizePurchasePayer(bundle.payer);
    payerTotals[payer] += bundle.totalPurchaseAmount;
    accumulateBundleCosts(bundle, byPayer[payer]);
  }

  const wang: FinancePayerBreakdown = {
    goods: byPayer.wang.goods,
    transport: byPayer.wang.transport,
    postage: byPayer.wang.shipping,
    other: byPayer.wang["other-cost"],
    total: payerTotals.wang,
  };
  const long: FinancePayerBreakdown = {
    goods: byPayer.long.goods,
    transport: byPayer.long.transport,
    postage: byPayer.long.shipping,
    other: byPayer.long["other-cost"],
    total: payerTotals.long,
  };

  return {
    goodsCostYen: wang.goods + long.goods,
    transportCostYen: wang.transport + long.transport,
    postageCostYen: wang.postage + long.postage,
    otherCostYen: wang.other + long.other,
    totalCostYen: wang.total + long.total,
    wangCostYen: wang.total,
    longCostYen: long.total,
    wang,
    long,
  };
}
