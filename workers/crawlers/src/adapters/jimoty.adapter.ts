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
import { ListingUnavailableError } from "./public-listing-status.js";

const SEARCH_ORIGIN = "https://jmty.jp";
const ALLOWED_HOSTS = new Set(["jmty.jp", "www.jmty.jp"]);
export const JIMOTY_PLACEHOLDER_SELLER_NAME = "ジモティー投稿者";

const ARTICLE_PATH_RE =
  /^\/(?:s\/)?([a-z0-9-]+)\/(sale-[a-z0-9-]+)\/article-([a-z0-9]+)\/?$/i;
const PLACEHOLDER_IMAGE_RE =
  /(?:^|[\/_\-.])(?:no[-_]?img|no[-_]?image|placeholder)(?:[\/_\-.]|$)/i;
const TRAILING_DATE_RE =
  /(?:\s*(?:(?:\d{4}年)?\d{1,2}月\d{1,2}日|\d+(?:分|時間|日)前|今日|昨日)\s*)+$/;

type RobotPolicy = {
  isAllowed(url: string, userAgent?: string): boolean | undefined;
};
const require = createRequire(import.meta.url);
const robotsParser = require("robots-parser") as (
  url: string,
  text: string,
) => RobotPolicy;

function compact(value: unknown) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

export function parseJimotyArticlePath(pathname: string) {
  const match = pathname.match(ARTICLE_PATH_RE);
  if (!match) return undefined;
  const [, prefectureSlug, categorySlug, sourceItemId] = match;
  return {
    prefectureSlug: prefectureSlug.toLowerCase(),
    categorySlug: categorySlug.toLowerCase(),
    sourceItemId,
    canonicalPath: `/${prefectureSlug.toLowerCase()}/${categorySlug.toLowerCase()}/article-${sourceItemId}`,
  };
}

function isJimotyPlaceholderImageUrl(raw: string | undefined): boolean {
  if (!raw) return true;
  const trimmed = raw.trim();
  if (!/^https?:\/\//i.test(trimmed)) return true;
  try {
    const parsed = new URL(trimmed);
    const decodedPath = decodeURIComponent(parsed.pathname).toLowerCase();
    return PLACEHOLDER_IMAGE_RE.test(decodedPath);
  } catch {
    return true;
  }
}

function sanitizeJimotyImages(values: Iterable<string | undefined>): string[] {
  const candidates: string[] = [];
  for (const value of values) {
    if (!value || isJimotyPlaceholderImageUrl(value)) continue;
    candidates.push(value);
  }
  return sanitizeProductImageUrls(candidates);
}

function parseJimotyPrice(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
  }
  const text = compact(value);
  if (!text) return undefined;
  if (/^無料$/.test(text)) return 0;
  if (/(?:時給|日給|月給|年収)/.test(text)) return undefined;
  const yenMatch = text.match(
    /(?:^|[^\d])(?:¥|￥|JPY)?\s*(\d{1,3}(?:,\d{3})+|\d{1,9})\s*円/i,
  );
  if (yenMatch) return Number(yenMatch[1].replace(/,/g, ""));
  const plainMatch = text.match(/^(?:¥|￥|JPY)?\s*(\d{1,3}(?:,\d{3})+|\d{1,9})$/i);
  return plainMatch ? Number(plainMatch[1].replace(/,/g, "")) : undefined;
}

function jimotySearchCardStatus(
  $: cheerio.CheerioAPI,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  card: cheerio.Cheerio<any>,
): "active" | "sold" {
  let closed = false;
  card.find("[aria-label]").each((_, element) => {
    if (/受付終了|募集終了|売り切れ|sold\s*out/i.test($(element).attr("aria-label") ?? ""))
      closed = true;
  });
  if (closed) return "sold";
  const badgeNodes = card
    .find('[class*="closed" i], [class*="sold" i], [data-testid*="sold" i]')
    .filter((_, element) => !$(element).hasClass("hide"));
  if (badgeNodes.length > 0) return "sold";
  card.find("*").each((_, element) => {
    const node = $(element);
    if (node.children().length > 0) return;
    if (
      node.closest(
        ".p-articles-list-title, .p-item-title, .p-item-detail, .p-favorite-box, .p-articles-list-fav-container",
      ).length > 0
    )
      return;
    const text = compact(node.text());
    if (
      /^(?:受付終了|募集終了|終了(?:しました)?|SOLD(?:\s*OUT)?|売り切れ(?:ました)?)[。.!！]?$/i.test(
        text,
      )
    )
      closed = true;
  });
  return closed ? "sold" : "active";
}

function extractSearchCardLocation(
  $: cheerio.CheerioAPI,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  card: cheerio.Cheerio<any>,
): { locationText?: string; detailContent?: string } {
  const mobileDetail = card.find(".p-articles-list-detail-content").first();
  if (mobileDetail.length > 0) {
    const clone = mobileDetail.clone();
    clone.find(".p-articles-list-fav-container, .js-fav-btn").remove();
    const detailContent = compact(clone.text()) || undefined;
    const parts: string[] = [];
    clone.find("span").each((_, span) => {
      const node = $(span);
      if (node.children().length > 0) return;
      const text = compact(node.text());
      if (!text) return;
      if (
        /^(?:(?:\d{4}年)?\d{1,2}月\d{1,2}日|\d+(?:分|時間|日)前|今日|昨日)$/.test(
          text,
        )
      )
        return;
      if (!parts.includes(text)) parts.push(text);
    });
    const stripped = parts.length
      ? parts.join(" ")
      : detailContent?.replace(TRAILING_DATE_RE, "").trim() || undefined;
    return {
      locationText: stripped || undefined,
      detailContent,
    };
  }

  const desktopParts: string[] = [];
  const pushPart = (raw: string) => {
    const text = compact(raw);
    if (text && !desktopParts.includes(text)) desktopParts.push(text);
  };
  pushPart(card.find(".p-item-secondary-important").first().text());
  card
    .find(
      '.p-item-supplementary-info a[href*="/a-"], .p-item-supplementary-info a[href*="/s-"]',
    )
    .each((_, anchor) => {
      pushPart($(anchor).text());
    });
  const locationText = desktopParts.length ? desktopParts.join(" ") : undefined;
  return { locationText, detailContent: locationText };
}

export function parseJimotySearchHtml(
  html: string,
  limit = 40,
): SearchResult[] {
  const $ = cheerio.load(html);
  const results: SearchResult[] = [];
  const seen = new Set<string>();
  $("li.p-articles-list-item").each((_, element) => {
    if (results.length >= limit) return false;
    const card = $(element);
    const anchor = card.find('a[href*="/article-"]').first();
    const href = anchor.attr("href");
    if (!href) return;
    let parsed: URL;
    try {
      parsed = new URL(href, SEARCH_ORIGIN);
    } catch {
      return;
    }
    if (!ALLOWED_HOSTS.has(parsed.hostname.toLowerCase())) return;
    const articlePath = parseJimotyArticlePath(parsed.pathname);
    if (!articlePath) return;
    const { sourceItemId, prefectureSlug, categorySlug, canonicalPath } =
      articlePath;
    if (seen.has(sourceItemId)) return;

    const img = card.find("img.lazy, img.p-item-image, img").first();
    const titleRaw =
      compact(card.find(".p-articles-list-title").first().text()) ||
      compact(card.find(".p-item-title a").first().text()) ||
      compact(card.find(".p-item-title").first().text()) ||
      compact(img.attr("alt"));
    if (!titleRaw || isExcludedCollectibleText(titleRaw)) return;

    const priceText =
      compact(card.find(".p-articles-list-important").first().text()) ||
      compact(card.find(".p-item-most-important").first().text());
    const priceCurrent = parseJimotyPrice(priceText);
    if (priceCurrent == null) return;

    const imageCandidate = img.attr("data-original") ?? img.attr("src");
    const imageUrls = sanitizeJimotyImages([imageCandidate]);
    const { locationText, detailContent } = extractSearchCardLocation($, card);
    const canonicalUrl = new URL(canonicalPath, SEARCH_ORIGIN).toString();

    const detailHint: RawItemDetail = {
      sourcePlatform: "jimoty",
      listingType: "direct",
      sourceItemId,
      sourceUrl: canonicalUrl,
      titleRaw,
      sellerName: JIMOTY_PLACEHOLDER_SELLER_NAME,
      sellerType: "individual",
      locationText,
      priceCurrent,
      shippingFee: undefined,
      conditionRaw: undefined,
      imageUrls,
      sourceData: {
        searchCard: {
          prefectureSlug,
          categorySlug,
          detailContent,
          locationText,
          priceText,
        },
        shippingStatus: "local_pickup",
      },
      status: jimotySearchCardStatus($, card),
      channel: "online",
    };

    seen.add(sourceItemId);
    results.push({
      sourceItemId,
      sourceUrl: canonicalUrl,
      titleHint: titleRaw,
      detailHint,
    });
  });
  return results;
}

type JimotyNextArticle = {
  id?: string;
  key?: string;
  title?: string;
  text?: string;
  created_at?: string;
  updated_at?: string;
  business?: boolean;
  closed?: boolean;
  destroyed?: boolean;
  destroyed_status?: string;
  closed_message?: string | null;
  important_field?: string;
  par_category_items?: {
    category_group_name?: string;
    price?: number | null;
  };
  locations?: Array<{
    map?: { area_name?: string; description?: string };
    prefecture?: { name?: string; name_with_suffix?: string };
    city?: { name?: string; name_with_suffix?: string };
    town?: { name?: string; name_with_suffix?: string };
    station?: { name?: string };
  }>;
  images?: Array<{
    large_url?: string;
    medium_url?: string;
    small_url?: string;
  }>;
};

type JimotyNextPostUser = {
  id?: string;
  name?: string;
  articles_count?: number;
  certification_status?: {
    business?: boolean;
    identified?: boolean;
    sms_authenticated?: boolean;
  };
  evaluation?: {
    evaluation_score?: number;
    count?: {
      good_evaluation_count?: number;
      normal_evaluation_count?: number;
      bad_evaluation_count?: number;
    };
  };
};

function nextDataArticleResults($: cheerio.CheerioAPI): {
  article?: JimotyNextArticle;
  postUser?: JimotyNextPostUser;
} {
  const raw = $("#__NEXT_DATA__").first().text();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as {
      props?: {
        pageProps?: {
          articleResults?: {
            article?: JimotyNextArticle;
            post_user?: JimotyNextPostUser;
          };
        };
      };
    };
    const results = parsed.props?.pageProps?.articleResults;
    return {
      article: results?.article,
      postUser: results?.post_user,
    };
  } catch {
    return {};
  }
}

function tableRowDetails($: cheerio.CheerioAPI) {
  const details: Record<string, string> = {};
  $("tr").each((_, row) => {
    const th = compact($(row).find("th").first().text());
    const tds = $(row).find("td");
    const key = th || compact(tds.eq(0).text());
    const value = th ? compact(tds.first().text()) : compact(tds.eq(1).text());
    if (key && value && !(key in details)) details[key] = value;
  });
  return details;
}

function formatNextLocation(
  locations: JimotyNextArticle["locations"],
): string | undefined {
  const first = locations?.[0];
  if (!first) return undefined;
  const parts: string[] = [];
  const push = (value: string | undefined) => {
    const clean = compact(value);
    if (clean && !parts.includes(clean)) parts.push(clean);
  };
  push(first.prefecture?.name_with_suffix ?? first.prefecture?.name);
  push(first.city?.name_with_suffix ?? first.city?.name);
  const station = compact(first.station?.name);
  if (station) push(station.endsWith("駅") ? station : `${station}駅`);
  if (parts.length) return parts.join(" ");
  return compact(first.map?.area_name) || undefined;
}

export function parseJimotyDetailHtml(
  html: string,
  sourceUrl: string,
  sourceItemId: string,
): RawItemDetail {
  const $ = cheerio.load(html);
  const { article, postUser } = nextDataArticleResults($);
  const details = tableRowDetails($);
  const normalizedId =
    compact(article?.key) || sourceItemId.replace(/^article-/i, "");

  const body = $("body").clone();
  body.find("script, style, noscript, template").remove();
  const bodyText = compact(body.text());

  const h1Clone = $("h1").first().clone();
  h1Clone.find("span").each((_, span) => {
    if (/投稿ID/.test($(span).text())) $(span).remove();
  });

  const titleRaw = compact(
    article?.title ??
      (compact(h1Clone.text()) ||
        $('meta[property="og:title"]')
          .attr("content")
          ?.replace(/\s*[|｜]\s*ジモティー.*$/i, "")),
  ).replace(/（投稿ID\s*[:：]\s*[a-z0-9]+）$/i, "").trim();

  const priceCurrent =
    parseJimotyPrice(article?.par_category_items?.price) ??
    parseJimotyPrice(article?.important_field) ??
    parseJimotyPrice(details["商品価格"] ?? details["価格"]);

  const closedByData = Boolean(
    article?.closed || article?.destroyed || article?.destroyed_status,
  );
  const closedByWording =
    /受付終了|募集終了|この投稿は削除されました|お探しのページは見つかりませんでした/i.test(
      bodyText,
    );
  const status: ItemStatus =
    closedByData || closedByWording ? "sold" : "active";

  if (!titleRaw || priceCurrent == null) {
    if (closedByData || closedByWording) {
      throw new ListingUnavailableError("sold");
    }
    throw new Error("Jimoty detail did not contain title and price");
  }

  const descriptionRaw =
    compact(article?.text) ||
    compact($('meta[property="og:description"]').attr("content"))
      .replace(/^【ジモティー】/, "")
      .replace(/\s*[|｜]\s*ジモティー.*$/i, "")
      .trim() ||
    undefined;

  const sellerAnchor = $('a[href*="/profiles/"]')
    .filter((_, anchor) => !/evaluations/.test($(anchor).attr("href") ?? ""))
    .first();
  const sellerHref = postUser?.id
    ? `/profiles/${postUser.id}`
    : sellerAnchor.attr("href");
  const sellerProfileUrl = sellerHref
    ? new URL(sellerHref, SEARCH_ORIGIN).toString()
    : undefined;
  const sellerName =
    compact(postUser?.name) ||
    compact(sellerAnchor.text()) ||
    JIMOTY_PLACEHOLDER_SELLER_NAME;
  const isBusiness = Boolean(
    article?.business || postUser?.certification_status?.business,
  );

  const locationText =
    formatNextLocation(article?.locations) ??
    (compact(details["受け渡し場所"]) || undefined);

  const structuredImages = (article?.images ?? []).map(
    (img) => img.large_url ?? img.medium_url ?? img.small_url,
  );
  const ogImage = $('meta[property="og:image"]').attr("content");
  const imageUrls = sanitizeJimotyImages(
    structuredImages.length ? structuredImages : [ogImage],
  );

  const parsedCreatedAt = article?.created_at
    ? new Date(article.created_at)
    : undefined;
  const listedAt =
    parsedCreatedAt && Number.isFinite(parsedCreatedAt.getTime())
      ? parsedCreatedAt
      : undefined;

  return {
    sourcePlatform: "jimoty",
    listingType: "direct",
    sourceItemId: normalizedId,
    sourceUrl,
    titleRaw,
    descriptionRaw,
    sellerName,
    sellerType: isBusiness ? "store" : "individual",
    sellerProfileUrl,
    sellerData: {
      sellerId: postUser?.id,
      sellerProfileUrl,
      articlesCount: postUser?.articles_count,
      evaluationScore: postUser?.evaluation?.evaluation_score,
      evaluationCounts: postUser?.evaluation?.count,
      business: isBusiness,
    },
    locationText,
    priceCurrent,
    shippingFee: undefined,
    listedAt,
    conditionRaw: undefined,
    imageUrls,
    sourceData: {
      details,
      locations: article?.locations,
      closed: Boolean(article?.closed),
      closedMessage: article?.closed_message ?? undefined,
      shippingStatus: "local_pickup",
      priceEventHints: {
        statusSignal: article?.destroyed
          ? "jimoty_destroyed"
          : article?.closed
            ? "jimoty_closed"
            : closedByWording
              ? "jimoty_closed_wording"
              : "jimoty_active",
        isZeroYenLocalPickup: priceCurrent === 0,
        hasExactSoldTime: false,
        shippingStatus: "local_pickup",
      },
      sellerProfileUrl,
      bodyText: bodyText.slice(0, 20_000),
    },
    status,
    channel: "online",
  };
}

export class JimotyAdapter implements SourceAdapter {
  readonly key = "jimoty";
  readonly displayName = "ジモティー";
  private lastRequestAt = new Map<string, number>();
  private robots = new Map<string, RobotPolicy>();
  private readonly userAgent =
    process.env.CRAWLER_USER_AGENT ?? "TokusatsuMonitor/1.0";

  async search(query: SearchQuery): Promise<SearchResult[]> {
    const pages = Math.max(1, Math.min(query.pages ?? 1, 4));
    const pageStart = Math.max(0, query.pageStart ?? 0);
    const limit = Math.max(1, Math.min(query.limit ?? 40, pages * 40));
    const results: SearchResult[] = [];
    const seen = new Set<string>();
    for (let index = 0; index < pages && results.length < limit; index += 1) {
      const page = pageStart + index + 1;
      const pathname = page > 1 ? `/all/sale/p-${page}` : "/all/sale";
      const url = new URL(pathname, SEARCH_ORIGIN);
      url.searchParams.set("keyword", query.keyword);
      const html = await this.fetchAllowed(url.toString());
      let addedOnPage = 0;
      for (const result of parseJimotySearchHtml(html, limit)) {
        if (seen.has(result.sourceItemId) || results.length >= limit) continue;
        seen.add(result.sourceItemId);
        results.push(result);
        addedOnPage += 1;
      }
      if (addedOnPage === 0) break;
    }
    return results;
  }

  async fetchDetail(item: SearchResult): Promise<RawItemDetail> {
    const parsed = new URL(item.sourceUrl, SEARCH_ORIGIN);
    const articlePath = parseJimotyArticlePath(parsed.pathname);
    const canonicalUrl = articlePath
      ? new URL(articlePath.canonicalPath, SEARCH_ORIGIN).toString()
      : item.sourceUrl;
    return parseJimotyDetailHtml(
      await this.fetchAllowed(canonicalUrl),
      canonicalUrl,
      articlePath?.sourceItemId ?? item.sourceItemId,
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
      if (/Jimoty returned (?:404|410)/i.test(String(error)))
        return { status: "sold", listingType: "direct" };
      throw error;
    }
  }

  async normalize(raw: RawItemDetail) {
    return normalizeRawItem(raw);
  }

  private async fetchAllowed(url: string) {
    const parsed = new URL(url);
    if (!ALLOWED_HOSTS.has(parsed.hostname.toLowerCase()))
      throw new Error(`Unsupported Jimoty URL (${url})`);
    const robots = await this.getRobots(parsed.origin);
    if (!robots.isAllowed(url, this.userAgent))
      throw new Error(`robots.txt disallows ${url}`);
    const delay = Math.max(
      3_000,
      Number(process.env.JIMOTY_CRAWL_DELAY_MS ?? 3_000),
    );
    const previous = this.lastRequestAt.get(parsed.origin) ?? 0;
    const elapsed = Date.now() - previous;
    if (elapsed < delay)
      await new Promise((resolve) => setTimeout(resolve, delay - elapsed));
    const response = await fetch(url, {
      headers: {
        "user-agent": this.userAgent,
        accept: "text/html,application/xhtml+xml",
        "accept-language": "ja,en;q=0.8",
      },
      signal: AbortSignal.timeout(30_000),
      redirect: "follow",
    });
    this.lastRequestAt.set(parsed.origin, Date.now());
    if (!response.ok) throw new Error(`Jimoty returned ${response.status}`);
    if (!ALLOWED_HOSTS.has(new URL(response.url).hostname.toLowerCase()))
      throw new Error(`Jimoty redirected unexpectedly (${response.url})`);
    return response.text();
  }

  private async getRobots(origin: string) {
    const cached = this.robots.get(origin);
    if (cached) return cached;
    const url = `${origin}/robots.txt`;
    const response = await fetch(url, {
      headers: { "user-agent": this.userAgent },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok)
      throw new Error(
        `Cannot verify Jimoty robots.txt (${response.status}); refusing crawl`,
      );
    const policy = robotsParser(url, await response.text());
    this.robots.set(origin, policy);
    return policy;
  }
}
