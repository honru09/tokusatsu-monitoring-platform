import * as cheerio from "cheerio";
import { createRequire } from "node:module";
import { isExcludedCollectibleText, normalizeRawItem } from "@tokusatsu/shared";
import type {
  ItemStatus,
  ItemStatusUpdate,
  RawItemDetail,
  SearchQuery,
  SearchResult,
  SourceAdapter,
  StoredItem,
} from "@tokusatsu/shared";
import { sanitizeProductImageUrls } from "./images.js";
import { shippingEvidence } from "./shipping.js";
import {
  ListingUnavailableError,
  publicListingUiStatus,
} from "./public-listing-status.js";

const ORIGIN = "https://paypayfleamarket.yahoo.co.jp";
const ROBOTS_URL = `${ORIGIN}/robots.txt`;
const MINIMUM_RATE_LIMIT_COOLDOWN_MS = 30_000;
const MAXIMUM_RATE_LIMIT_COOLDOWN_MS = 6 * 60 * 60_000;

type YahooFleamarketRequestGateOptions = {
  now?: () => number;
  wait?: (milliseconds: number) => Promise<void>;
};

/**
 * One process-wide platform lane shared by discovery, status refresh and
 * seller backfill. Serializing the actual HTTP boundary makes the crawl delay
 * atomic: concurrent BullMQ workers cannot all observe the same stale
 * `lastRequestAt` value and burst at Yahoo together.
 */
export class YahooFleamarketRequestGate {
  private tail: Promise<void> = Promise.resolve();
  private nextAllowedAt = 0;
  private readonly now: () => number;
  private readonly wait: (milliseconds: number) => Promise<void>;

  constructor(options: YahooFleamarketRequestGateOptions = {}) {
    this.now = options.now ?? Date.now;
    this.wait =
      options.wait ??
      ((milliseconds) =>
        new Promise((resolve) => setTimeout(resolve, milliseconds)));
  }

  run<T>(minimumDelayMs: number, operation: () => Promise<T>): Promise<T> {
    const boundedDelay = Number.isFinite(minimumDelayMs)
      ? Math.max(0, Math.floor(minimumDelayMs))
      : 0;
    const execute = async () => {
      const waitMs = Math.max(0, this.nextAllowedAt - this.now());
      if (waitMs > 0) await this.wait(waitMs);
      this.nextAllowedAt = Math.max(
        this.nextAllowedAt,
        this.now() + boundedDelay,
      );
      return operation();
    };
    const pending = this.tail.then(execute, execute);
    this.tail = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }

  defer(milliseconds: number) {
    if (!Number.isFinite(milliseconds) || milliseconds <= 0) return;
    this.nextAllowedAt = Math.max(
      this.nextAllowedAt,
      this.now() + Math.floor(milliseconds),
    );
  }
}

export function yahooFleamarketRetryAfterMs(
  value: string | null,
  attempt: number,
  now = Date.now(),
) {
  const normalizedAttempt = Number.isFinite(attempt)
    ? Math.max(0, Math.min(Math.floor(attempt), 5))
    : 0;
  const fallback = 60_000 * 2 ** normalizedAttempt;
  const trimmed = value?.trim();
  let requested: number | undefined;
  if (trimmed && /^\d+(?:\.\d+)?$/.test(trimmed)) {
    requested = Number(trimmed) * 1_000;
  } else if (trimmed) {
    const retryAt = Date.parse(trimmed);
    if (Number.isFinite(retryAt)) requested = retryAt - now;
  }
  const cooldown = Number.isFinite(requested) ? requested! : fallback;
  return Math.max(
    MINIMUM_RATE_LIMIT_COOLDOWN_MS,
    Math.min(Math.ceil(cooldown), MAXIMUM_RATE_LIMIT_COOLDOWN_MS),
  );
}

const sharedYahooFleamarketRequestGate = new YahooFleamarketRequestGate();

type RobotPolicy = {
  isAllowed(url: string, userAgent?: string): boolean | undefined;
};
const require = createRequire(import.meta.url);
const robotsParser = require("robots-parser") as (
  url: string,
  text: string,
) => RobotPolicy;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function number(value: unknown): number | undefined {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function date(value: unknown): Date | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

export function isYahooFleamarketPlaceholderSellerName(value: unknown) {
  const name = text(value);
  if (!name) return false;
  return (
    name === "Yahoo!フリマ" ||
    name === "Yahoo！フリマ" ||
    /^Yahoo(?:!|！)フリマ(?:出品者|卖家)(?:\s+[a-z0-9_-]+)?$/i.test(name)
  );
}

function publicSellerName(...values: unknown[]) {
  return values
    .map(text)
    .find((value) => value && !isYahooFleamarketPlaceholderSellerName(value));
}

function nextState(html: string) {
  const $ = cheerio.load(html);
  const raw = $("#__NEXT_DATA__").text();
  if (!raw) return {};
  try {
    const root = record(JSON.parse(raw));
    return record(record(root.props).initialState);
  } catch {
    return {};
  }
}

function conditionText(value: unknown) {
  const labels: Record<string, string> = {
    new: "未使用",
    used10: "目立った傷や汚れなし",
    used20: "やや傷や汚れあり",
    used40: "傷や汚れあり",
    used60: "全体的に状態が悪い",
  };
  const key = String(value ?? "");
  return labels[key] ?? (key || undefined);
}

function itemAvailability(value: unknown, isPurchased: unknown): ItemStatus {
  if (isPurchased === true) return "sold";
  const status = String(value ?? "").toUpperCase();
  if (status === "OPEN") return "active";
  if (
    ["SOLD", "SOLD_OUT", "PURCHASED", "TRADING", "COMPLETED"].includes(status)
  )
    return "sold";
  if (["CLOSE", "CLOSED", "DELETED", "REMOVED", "STOPPED"].includes(status))
    return "ended";
  if (status === "RESERVED") return "reserved";
  return "unknown";
}

export function parseYahooFleamarketSearchHtml(
  html: string,
  limit = 100,
): SearchResult[] {
  const state = nextState(html);
  const search = record(record(state.searchState).search);
  const result = record(search.result);
  const rows = array(result.items);
  const results: SearchResult[] = [];
  for (const raw of rows) {
    if (results.length >= limit) break;
    const row = record(raw);
    const sourceItemId = text(row.id);
    const titleRaw = text(row.title);
    const priceCurrent = number(row.price);
    if (
      !sourceItemId ||
      !/^z\d+$/i.test(sourceItemId) ||
      !titleRaw ||
      priceCurrent == null ||
      isExcludedCollectibleText(titleRaw)
    )
      continue;
    const category = record(row.category);
    const categoryPath = array(category.path).map(record);
    const categoryText = categoryPath
      .map((entry) => text(entry.name))
      .filter(Boolean)
      .join(" / ");
    if (isExcludedCollectibleText(categoryText)) continue;
    const sourceUrl = `${ORIGIN}/item/${sourceItemId}`;
    const seller = record(row.seller);
    const sellerId = text(row.sellerId) ?? text(seller.id);
    const sellerName = publicSellerName(
      row.sellerNickname,
      row.sellerName,
      seller.nickname,
      seller.name,
      seller.displayName,
    );
    const status = itemAvailability(
      row.itemStatus ?? row.status,
      row.isPurchased,
    );
    const imageUrls = sanitizeProductImageUrls(
      [text(row.thumbnailImageUrl)].filter((value): value is string =>
        Boolean(value),
      ),
    );
    const detailHint: RawItemDetail = {
      sourcePlatform: "yahoo_fleamarket",
      listingType: "direct",
      sourceItemId,
      sourceUrl,
      titleRaw,
      sellerName,
      sellerType: sellerName ? "individual" : undefined,
      sellerProfileUrl: sellerId ? `${ORIGIN}/user/${sellerId}` : undefined,
      sellerData: {
        sellerId,
        nickname: sellerName,
        goodRatio: number(seller.goodRatio),
        numRating: number(seller.numRating),
      },
      priceCurrent,
      shippingFee: 0,
      listedAt: date(row.openTime),
      conditionRaw: conditionText(row.condition),
      imageUrls,
      sourceData: {
        searchItem: row,
        categoryText,
        shippingText: "Yahoo!フリマは全品送料無料・匿名配送",
        shippingStatus: "free",
      },
      status,
      channel: "online",
    };
    results.push({ sourceItemId, sourceUrl, titleHint: titleRaw, detailHint });
  }
  return results;
}

export function parseYahooFleamarketDetailHtml(
  html: string,
  sourceUrl: string,
  sourceItemId: string,
): RawItemDetail {
  const uiStatus = publicListingUiStatus(cheerio.load(html));
  const state = nextState(html);
  const item = record(record(record(state.itemsState).items).item);
  if (text(item.id) !== sourceItemId) {
    if (uiStatus === "sold" || uiStatus === "ended")
      throw new ListingUnavailableError(uiStatus);
    throw new Error("Yahoo! Fleamarket detail state did not match the item");
  }
  const titleRaw = text(item.title);
  const priceCurrent = number(item.price);
  if (!titleRaw || priceCurrent == null)
    throw new Error("Yahoo! Fleamarket detail did not contain title and price");
  const descriptionRaw = text(item.description);
  const seller = record(item.seller);
  const sellerId = text(seller.id);
  const sellerName = publicSellerName(
    seller.nickname,
    seller.name,
    seller.displayName,
  );
  const imageCandidates = [
    ...array(item.images).map((entry) => text(record(entry).url)),
    ...array(item.media).map((entry) =>
      text(record(record(entry).content).url),
    ),
  ].filter((value): value is string => Boolean(value));
  // Yahoo!フリマ exposes the same gallery through both `images` and `media`.
  // Count the public, canonical gallery after deduplication so the persisted
  // source payload cannot claim twice as many images as ItemImage stores.
  const images = sanitizeProductImageUrls(imageCandidates);
  const shipping = shippingEvidence(
    {
      shippingDetails: {
        shippingRate: { value: 0, currency: "JPY" },
      },
    },
    "Yahoo!フリマは全品送料無料・匿名配送",
  );
  const condition = record(item.condition);
  const categoryList = array(item.categoryList).map(record);
  const brandList = array(item.brandList).map(record);
  const statusText = String(item.status ?? "").toUpperCase();
  const status =
    uiStatus ??
    itemAvailability(item.status ?? item.itemStatus, item.isPurchased);
  const relevantItemData = {
    pvCount: number(item.pvCount),
    likeCount: number(item.likeCount),
    questionCount: number(item.questionCount),
    offerCount: number(item.offerCount),
    createDate: text(item.createDate),
    openDate: text(item.openDate),
    updateDate: text(item.updateDate),
    categoryList,
    brandList,
    deliveryMethod: record(item.deliveryMethod),
    deliverySchedule: record(item.deliverySchedule),
    location: text(item.location),
    condition,
    status: statusText,
    productCategory: record(item.productCategory),
    specs: array(item.specs),
    hashtags: array(item.hashtags),
    imageCount: images.length,
  };
  return {
    sourcePlatform: "yahoo_fleamarket",
    listingType: "direct",
    sourceItemId,
    sourceUrl,
    titleRaw,
    descriptionRaw,
    sellerName,
    sellerType: sellerName ? "individual" : undefined,
    sellerProfileUrl: sellerId ? `${ORIGIN}/user/${sellerId}` : undefined,
    sellerData: {
      sellerId,
      nickname: sellerName,
      rating: record(seller.rating),
      tradingRecord: record(seller.tradingRecord),
      externalTradingRecord: record(seller.externalTradingRecord),
      image: record(seller.image),
      isKycCompleted: seller.isKycCompleted === true,
      isTrusted: seller.isTrusted === true,
      isGold: seller.isGold === true,
      shipBadgeLevel: text(seller.shipBadgeLevel),
    },
    locationText: text(item.location),
    priceCurrent,
    shippingFee: shipping.fee,
    listedAt: date(item.createDate) ?? date(item.openDate),
    conditionRaw: text(condition.text) ?? conditionText(condition.key),
    imageUrls: images,
    sourceData: {
      item: relevantItemData,
      seller: {
        id: sellerId,
        nickname: sellerName,
        rating: record(seller.rating),
        tradingRecord: record(seller.tradingRecord),
        externalTradingRecord: record(seller.externalTradingRecord),
        image: record(seller.image),
        isKycCompleted: seller.isKycCompleted === true,
        isTrusted: seller.isTrusted === true,
        isGold: seller.isGold === true,
        shipBadgeLevel: text(seller.shipBadgeLevel),
      },
      shippingText: "Yahoo!フリマは全品送料無料・匿名配送",
      shippingStatus: shipping.status,
      priceEventHints: {
        statusSignal:
          item.isPurchased === true
            ? "yahoo_fleamarket_purchased"
            : statusText || "unknown",
        hasExactSoldTime: false,
        shippingStatus: shipping.status,
        offerCount: number(item.offerCount) ?? null,
      },
      bodyText: [titleRaw, descriptionRaw, JSON.stringify(relevantItemData)]
        .filter(Boolean)
        .join("\n")
        .slice(0, 20_000),
    },
    status,
    channel: "online",
  };
}

export class YahooFleamarketAdapter implements SourceAdapter {
  readonly key = "yahoo_fleamarket";
  readonly displayName = "Yahoo!フリマ";
  private robots?: RobotPolicy;
  private robotsPromise?: Promise<RobotPolicy>;
  private readonly fetchImpl: typeof fetch;
  private readonly requestGate: YahooFleamarketRequestGate;
  private readonly userAgent =
    process.env.CRAWLER_USER_AGENT ?? "TokusatsuMonitor/1.0";

  constructor(
    options: {
      fetchImpl?: typeof fetch;
      requestGate?: YahooFleamarketRequestGate;
    } = {},
  ) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.requestGate = options.requestGate ?? sharedYahooFleamarketRequestGate;
  }

  async search(query: SearchQuery): Promise<SearchResult[]> {
    const pages = Math.max(1, Math.min(query.pages ?? 1, 4));
    const pageStart = Math.max(0, query.pageStart ?? 0);
    const limit = Math.max(1, Math.min(query.limit ?? 50, pages * 100));
    const results: SearchResult[] = [];
    const seen = new Set<string>();
    for (let index = 0; index < pages && results.length < limit; index += 1) {
      const page = pageStart + index + 1;
      const url = new URL(
        `/search/${encodeURIComponent(query.keyword)}`,
        ORIGIN,
      );
      if (page > 1) url.searchParams.set("page", String(page));
      const html = await this.fetchAllowed(url.toString());
      for (const result of parseYahooFleamarketSearchHtml(html, limit)) {
        if (seen.has(result.sourceItemId) || results.length >= limit) continue;
        seen.add(result.sourceItemId);
        results.push(result);
      }
    }
    return results;
  }

  async fetchDetail(item: SearchResult): Promise<RawItemDetail> {
    return parseYahooFleamarketDetailHtml(
      await this.fetchAllowed(item.sourceUrl),
      item.sourceUrl,
      item.sourceItemId,
    );
  }

  async refreshStatus(item: StoredItem): Promise<ItemStatusUpdate> {
    try {
      const detail = await this.fetchDetail({
        sourceItemId: item.sourceItemId,
        sourceUrl: item.sourceUrl,
      });
      return {
        status: detail.status,
        listingType: "direct",
        priceCurrent: detail.priceCurrent,
        shippingFee: detail.shippingFee,
      };
    } catch (error) {
      if (error instanceof ListingUnavailableError)
        return { status: error.status, listingType: "direct" };
      if (/Yahoo! Fleamarket returned (?:404|410)/i.test(String(error)))
        return { status: "sold", listingType: "direct" };
      throw error;
    }
  }

  async normalize(raw: RawItemDetail) {
    return normalizeRawItem(raw);
  }

  private async fetchAllowed(url: string) {
    const parsed = new URL(url);
    if (parsed.hostname !== "paypayfleamarket.yahoo.co.jp")
      throw new Error(`Unsupported Yahoo! Fleamarket URL (${url})`);
    const robots = await this.getRobots();
    if (!robots.isAllowed(url, this.userAgent))
      throw new Error(`robots.txt disallows ${url}`);
    const configuredDelay = Number(
      process.env.YAHOO_FLEAMARKET_CRAWL_DELAY_MS ?? 5_000,
    );
    const delay = Number.isFinite(configuredDelay)
      ? Math.max(5_000, configuredDelay)
      : 5_000;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const response = await this.requestGate.run(delay, async () => {
        const result = await this.fetchImpl(url, {
          headers: {
            "user-agent": this.userAgent,
            accept: "text/html,application/xhtml+xml",
            "accept-language": "ja,en;q=0.8",
          },
          signal: AbortSignal.timeout(30_000),
          redirect: "follow",
        });
        if (result.status === 429) {
          this.requestGate.defer(
            yahooFleamarketRetryAfterMs(
              result.headers.get("retry-after"),
              attempt,
            ),
          );
        }
        return result;
      });
      if (response.status === 429) {
        await response.arrayBuffer().catch(() => undefined);
        if (attempt < 2) continue;
      }
      if (!response.ok)
        throw new Error(`Yahoo! Fleamarket returned ${response.status}`);
      if (new URL(response.url).hostname !== "paypayfleamarket.yahoo.co.jp")
        throw new Error(
          `Yahoo! Fleamarket redirected unexpectedly (${response.url})`,
        );
      return response.text();
    }
    throw new Error("Yahoo! Fleamarket exhausted rate-limit retries");
  }

  private async getRobots() {
    if (this.robots) return this.robots;
    if (this.robotsPromise) return this.robotsPromise;
    const pending = (async () => {
      const response = await this.fetchImpl(ROBOTS_URL, {
        headers: { "user-agent": this.userAgent },
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok)
        throw new Error(
          `Cannot verify Yahoo! Fleamarket robots.txt (${response.status}); refusing crawl`,
        );
      const policy = robotsParser(ROBOTS_URL, await response.text());
      this.robots = policy;
      return policy;
    })();
    this.robotsPromise = pending;
    try {
      return await pending;
    } finally {
      if (this.robotsPromise === pending) this.robotsPromise = undefined;
    }
  }
}
