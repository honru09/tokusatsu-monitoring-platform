import { describe, expect, it } from "vitest";
import { ListingUnavailableError } from "./public-listing-status.js";
import {
  JIMOTY_PLACEHOLDER_SELLER_NAME,
  JimotyAdapter,
  parseJimotyDetailHtml,
  parseJimotySearchHtml,
} from "./jimoty.adapter.js";

const NO_IMG_GIF =
  "https://cdn.jmty.jp/assets/article/no_img-2ff8109f32ef690460ac4ab7b46a91f9b2de170e3553004f2df52c777140a6d8.gif";

describe("Jimoty parsing", () => {
  it("parses mobile SSR cards covering normal price, 0 yen free giveaway, no_img placeholder, and strong highlight tags", () => {
    const html = `
      <ul>
        <li class="p-articles-list-item">
          <a href="/s/miyagi/sale-toy/article-1tyois">
            <div class="p-articles-list-image-container">
              <img class="lazy" data-original="https://cdn.jmty.jp/articles/images/6b2397dddda3a259e369449c/thumb_m_file.jpg" alt="仮面ライダーウィザード ベルトリングセット" src="${NO_IMG_GIF}">
            </div>
            <div class="p-articles-list-details-container">
              <div class="p-articles-list-title"><strong>仮面ライダー</strong>ウィザード　ベルトリングセット</div>
              <div class="p-articles-list-important">29,000円</div>
              <div class="p-articles-list-detail-content">
                <div><span>宮城県 黒松駅</span></div>
                <span>12月17日</span>
              </div>
            </div>
          </a>
        </li>
        <li class="p-articles-list-item">
          <a href="/s/kagawa/sale-toy/article-1tyfree">
            <div class="p-articles-list-image-container">
              <img class="lazy" alt="仮面ライダー ソフビ まとめ売り" src="${NO_IMG_GIF}">
            </div>
            <div class="p-articles-list-details-container">
              <div class="p-articles-list-title"><strong>仮面ライダー</strong> <strong>ソフビ</strong> まとめ売り</div>
              <div class="p-articles-list-important">0円</div>
              <div class="p-articles-list-detail-content">香川県 丸亀駅 12月17日</div>
            </div>
          </a>
        </li>
        <li class="p-articles-list-item">
          <a href="/s/tokyo/sale-toy/article-1tybook">
            <div class="p-articles-list-title"><strong>仮面ライダー</strong> コミック 全巻</div>
            <div class="p-articles-list-important">1,200円</div>
          </a>
        </li>
        <li class="p-articles-list-item">
          <a href="https://jmty.jp/shizuoka/rec-lig/alliance-rec_techouse_1202795?ex=1">
            <div class="p-articles-list-title">組立・加工・プレス</div>
            <div class="p-articles-list-important">時給1,610円</div>
          </a>
        </li>
      </ul>`;

    const results = parseJimotySearchHtml(html);
    expect(results).toHaveLength(2);

    expect(results[0]).toMatchObject({
      sourceItemId: "1tyois",
      sourceUrl: "https://jmty.jp/miyagi/sale-toy/article-1tyois",
      titleHint: "仮面ライダーウィザード ベルトリングセット",
    });
    expect(results[0].detailHint).toMatchObject({
      sourcePlatform: "jimoty",
      listingType: "direct",
      sourceItemId: "1tyois",
      titleRaw: "仮面ライダーウィザード ベルトリングセット",
      priceCurrent: 29_000,
      locationText: "宮城県 黒松駅",
      sellerName: JIMOTY_PLACEHOLDER_SELLER_NAME,
      sellerType: "individual",
      imageUrls: [
        "https://cdn.jmty.jp/articles/images/6b2397dddda3a259e369449c/thumb_m_file.jpg",
      ],
      status: "active",
      channel: "online",
    });
    expect(results[0].detailHint?.shippingFee).toBeUndefined();

    expect(results[1]).toMatchObject({
      sourceItemId: "1tyfree",
      sourceUrl: "https://jmty.jp/kagawa/sale-toy/article-1tyfree",
      titleHint: "仮面ライダー ソフビ まとめ売り",
    });
    expect(results[1].detailHint).toMatchObject({
      priceCurrent: 0,
      locationText: "香川県 丸亀駅",
      imageUrls: [],
      status: "active",
    });
    expect(results[1].detailHint?.shippingFee).toBeUndefined();
  });

  it("parses desktop SSR cards with prefecture, city and station location", () => {
    const html = `
      <ul>
        <li class="p-articles-list-item">
          <div class="p-item-image-component">
            <a class="p-item-image-link" href="https://jmty.jp/kagawa/sale-toy/article-1tyoj4">
              <img alt="仮面ライダー ゼロワン DX変身ベルト" class="p-item-image" src="https://cdn.jmty.jp/articles/images/6b2397f98d688982e362fe1f/thumb_m_file.jpg">
            </a>
          </div>
          <div class="p-item-content-info">
            <div class="p-item-title">
              <a href="https://jmty.jp/kagawa/sale-toy/article-1tyoj4"><strong>仮面ライダー</strong> ゼロワン DX変身ベルト</a>
            </div>
            <div class="p-item-important-field">
              <div class="p-item-most-important"><b>1,500円</b></div>
              <div class="p-item-secondary-important"><a href="/kagawa/sale-toy">香川</a></div>
              <div class="p-item-supplementary-info">
                <a href="/kagawa/sale-toy/g-1531/a-698-marugame">丸亀市</a>
                <a href="/kagawa/sale-toy/g-1531/s-1180611">丸亀駅</a>
                <a href="/all/sale-toy/g-1531">おもちゃ</a>
              </div>
            </div>
          </div>
        </li>
      </ul>`;

    const [result] = parseJimotySearchHtml(html);
    expect(result).toMatchObject({
      sourceItemId: "1tyoj4",
      sourceUrl: "https://jmty.jp/kagawa/sale-toy/article-1tyoj4",
    });
    expect(result.detailHint).toMatchObject({
      titleRaw: "仮面ライダー ゼロワン DX変身ベルト",
      priceCurrent: 1_500,
      locationText: "香川 丸亀市 丸亀駅",
      imageUrls: [
        "https://cdn.jmty.jp/articles/images/6b2397f98d688982e362fe1f/thumb_m_file.jpg",
      ],
      status: "active",
    });
    expect(result.detailHint?.shippingFee).toBeUndefined();
  });

  it("marks a search card sold only for closed badges, not title wording", () => {
    const html = `
      <ul>
        <li class="p-articles-list-item">
          <a href="/s/tokyo/sale-toy/article-1closed">
            <div class="p-articles-list-title">仮面ライダー DXベルト</div>
            <div class="p-articles-list-important">3,000円</div>
            <span class="p-articles-list-label">受付終了</span>
          </a>
        </li>
        <li class="p-articles-list-item">
          <a href="/s/tokyo/sale-toy/article-1active">
            <div class="p-articles-list-title">受付終了間近 仮面ライダー DXベルト</div>
            <div class="p-articles-list-important">3,000円</div>
          </a>
        </li>
      </ul>`;

    const results = parseJimotySearchHtml(html);
    expect(results.map((r) => r.detailHint?.status)).toEqual([
      "sold",
      "active",
    ]);
  });

  it("extracts full detail from __NEXT_DATA__ including 0 yen giveaway, location, seller and gallery without fabricating shippingFee", () => {
    const nextData = {
      props: {
        pageProps: {
          articleResults: {
            article: {
              key: "1tyois",
              title: "仮面ライダーウィザード ベルトリングセット",
              text: "自宅保管の中古品です。リング10個付き。",
              created_at: "2026-12-17T17:06:32.391+09:00",
              business: false,
              closed: false,
              destroyed: false,
              destroyed_status: "",
              important_field: "0円",
              par_category_items: {
                category_group_name: "sale",
                price: 0,
              },
              locations: [
                {
                  prefecture: { name: "宮城", name_with_suffix: "宮城県" },
                  city: { name: "仙台", name_with_suffix: "仙台市" },
                  station: { name: "黒松" },
                },
              ],
              images: [
                {
                  large_url:
                    "https://cdn.jmty.jp/articles/images/6b2397dddda3a259e369449c/slide_file.jpg",
                },
                {
                  large_url:
                    "https://cdn.jmty.jp/articles/images/6b2397ddda0b8a88ca281c5b/slide_file.jpg",
                },
              ],
            },
            post_user: {
              id: "6975c24460b008f46e399936",
              name: "みやぎ太郎",
              articles_count: 26,
              certification_status: { business: false },
              evaluation: {
                evaluation_score: 5,
                count: {
                  good_evaluation_count: 37,
                  normal_evaluation_count: 0,
                  bad_evaluation_count: 0,
                },
              },
            },
          },
        },
      },
    };
    const html = `<html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(nextData)}</script></body></html>`;

    const detail = parseJimotyDetailHtml(
      html,
      "https://jmty.jp/miyagi/sale-toy/article-1tyois",
      "article-1tyois",
    );
    expect(detail).toMatchObject({
      sourcePlatform: "jimoty",
      listingType: "direct",
      sourceItemId: "1tyois",
      titleRaw: "仮面ライダーウィザード ベルトリングセット",
      descriptionRaw: "自宅保管の中古品です。リング10個付き。",
      sellerName: "みやぎ太郎",
      sellerType: "individual",
      sellerProfileUrl: "https://jmty.jp/profiles/6975c24460b008f46e399936",
      locationText: "宮城県 仙台市 黒松駅",
      priceCurrent: 0,
      status: "active",
      channel: "online",
    });
    expect(detail.shippingFee).toBeUndefined();
    expect(detail.imageUrls).toEqual([
      "https://cdn.jmty.jp/articles/images/6b2397dddda3a259e369449c/slide_file.jpg",
      "https://cdn.jmty.jp/articles/images/6b2397ddda0b8a88ca281c5b/slide_file.jpg",
    ]);
  });

  it("treats closed or deleted detail pages without price as unavailable", () => {
    expect(() =>
      parseJimotyDetailHtml(
        "<html><body><p>この投稿は受付終了しました</p></body></html>",
        "https://jmty.jp/tokyo/sale-toy/article-1tyend",
        "1tyend",
      ),
    ).toThrow(ListingUnavailableError);
  });

  it("keeps the parse failure for a price-less page without closed evidence", () => {
    expect(() =>
      parseJimotyDetailHtml(
        "<html><body><h1>仮面ライダー DX変身ベルト</h1></body></html>",
        "https://jmty.jp/tokyo/sale-toy/article-1tybad",
        "1tybad",
      ),
    ).toThrow("Jimoty detail did not contain title and price");
  });

  it("turns 404 and unavailable errors into sold status in refreshStatus", async () => {
    const adapter = new JimotyAdapter();
    (adapter as unknown as { fetchDetail: () => Promise<never> }).fetchDetail =
      async () => {
        throw new Error("Jimoty returned 404");
      };
    await expect(
      adapter.refreshStatus({
        sourceItemId: "1tyois",
        sourceUrl: "https://jmty.jp/miyagi/sale-toy/article-1tyois",
        status: "active",
      }),
    ).resolves.toEqual({ status: "sold", listingType: "direct" });

    (adapter as unknown as { fetchDetail: () => Promise<never> }).fetchDetail =
      async () => {
        throw new ListingUnavailableError("sold");
      };
    await expect(
      adapter.refreshStatus({
        sourceItemId: "1tyois",
        sourceUrl: "https://jmty.jp/miyagi/sale-toy/article-1tyois",
        status: "active",
      }),
    ).resolves.toEqual({ status: "sold", listingType: "direct" });
  });

  it("builds canonical page 1 and /all/sale/p-N pagination URLs in search", async () => {
    const adapter = new JimotyAdapter();
    const fetchedUrls: string[] = [];
    (
      adapter as unknown as { fetchAllowed: (url: string) => Promise<string> }
    ).fetchAllowed = async (url: string) => {
      fetchedUrls.push(url);
      const id = fetchedUrls.length === 1 ? "1page1" : "1page2";
      return `<ul><li class="p-articles-list-item">
        <a href="/s/tokyo/sale-toy/article-${id}">
          <div class="p-articles-list-title">仮面ライダー DXベルト ${id}</div>
          <div class="p-articles-list-important">2,500円</div>
        </a></li></ul>`;
    };

    const results = await adapter.search({
      keyword: "仮面ライダー",
      pages: 2,
      limit: 10,
    });
    expect(fetchedUrls).toEqual([
      "https://jmty.jp/all/sale?keyword=%E4%BB%AE%E9%9D%A2%E3%83%A9%E3%82%A4%E3%83%80%E3%83%BC",
      "https://jmty.jp/all/sale/p-2?keyword=%E4%BB%AE%E9%9D%A2%E3%83%A9%E3%82%A4%E3%83%80%E3%83%BC",
    ]);
    expect(results.map((r) => r.sourceItemId)).toEqual(["1page1", "1page2"]);
  });
});
