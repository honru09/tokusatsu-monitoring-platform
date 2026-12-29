import { describe, expect, it } from "vitest";
import { classifyPriceAndSaleEvent } from "@tokusatsu/shared";
import { parseMercariSearchResponse } from "./mercari.adapter.js";
import { parseRakumaDetailHtml } from "./rakuma.adapter.js";
import { parseYahooFleamarketDetailHtml } from "./yahoo-fleamarket.adapter.js";
import { parseJimotyDetailHtml } from "./jimoty.adapter.js";
import { parseSurugayaSearchHtml } from "./surugaya.adapter.js";

describe("K11: crawler adapter price & sold-event evidence hints", () => {
  it("Mercari search separates ITEM_STATUS_STOP (withdrawn -> E4) and shippingPayerId=1 (COD)", () => {
    const results = parseMercariSearchResponse({
      items: [
        {
          id: "m1234567890",
          name: "CSM ファイズドライバー",
          price: 25000,
          status: "ITEM_STATUS_STOP",
          shippingPayerId: "1",
          itemConditionId: "3",
          created: 1700000000,
          thumbnails: [],
        },
      ],
    });
    expect(results).toHaveLength(1);
    const hint = results[0]!.detailHint!;
    const sourceData = hint.sourceData as Record<string, unknown>;
    const peh = sourceData.priceEventHints as Record<string, unknown>;
    expect(sourceData.shippingStatus).toBe("cod");
    expect(peh.withdrawnOrStopped).toBe(true);

    const audited = classifyPriceAndSaleEvent({
      sourceKey: "mercari",
      status: hint.status,
      priceCurrent: hint.priceCurrent,
      shippingFee: hint.shippingFee,
      shippingStatus: String(sourceData.shippingStatus),
      statusSignal: String(peh.statusSignal),
      withdrawnOrRelisted: Boolean(peh.withdrawnOrStopped),
    });
    expect(audited.evidenceTier).toBe("E4");
    expect(audited.feeBasis).toBe("buyer_cod");
  });

  it("Jimoty ¥0 無料 local-pickup closed posting classifies as E4 local_pickup_zero", () => {
    const html = `
      <html><head>
        <script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
          props: {
            pageProps: {
              articleResults: {
                article: {
                  key: "abc123",
                  title: "仮面ライダー ソフビ 無料",
                  text: "直接引き取り限定",
                  closed: true,
                  created_at: "2026-12-01T00:00:00Z",
                  par_category_items: { price: 0 },
                },
                post_user: { id: "u1", name: "local_user" },
              },
            },
          },
        })}</script>
      </head><body><h1>仮面ライダー ソフビ 無料</h1>受付終了</body></html>
    `;
    const detail = parseJimotyDetailHtml(
      html,
      "https://jmty.jp/tokyo/sale-toy/article-abc123",
      "abc123",
    );
    const sd = detail.sourceData as Record<string, unknown>;
    const peh = sd.priceEventHints as Record<string, unknown>;
    expect(detail.priceCurrent).toBe(0);
    expect(peh.isZeroYenLocalPickup).toBe(true);

    const audited = classifyPriceAndSaleEvent({
      sourceKey: "jimoty",
      status: detail.status,
      priceCurrent: detail.priceCurrent,
      shippingStatus: String(sd.shippingStatus),
      isLocalPickup: true,
      statusSignal: String(peh.statusSignal),
    });
    expect(audited.evidenceTier).toBe("E4");
    expect(audited.priceSemantic).toBe("local_pickup_zero");
  });

  it("Rakuma sold detail with 着払い records buyer_cod & E2 sold_estimated_total", () => {
    const html = `
      <html><head>
        <script type="application/ld+json">${JSON.stringify({
          "@type": "Product",
          name: "DX ゼロワンドライバー",
          offers: {
            price: "5200",
            availability: "https://schema.org/SoldOut",
          },
        })}</script>
      </head><body>
        <h1>DX ゼロワンドライバー</h1>
        <table><tr><th>配送料の負担</th><td>着払い（購入者負担）</td></tr></table>
        <div>売り切れ</div>
      </body></html>
    `;
    const detail = parseRakumaDetailHtml(
      html,
      "https://item.fril.jp/abcdef0123456789abcdef01",
      "abcdef0123456789abcdef01",
    );
    const sd = detail.sourceData as Record<string, unknown>;
    const peh = sd.priceEventHints as Record<string, unknown>;
    expect(peh.statusSignal).toBe("rakuma_explicit_sold");
    expect(peh.hasExactSoldTime).toBe(false);

    const audited = classifyPriceAndSaleEvent({
      sourceKey: "rakuma",
      status: detail.status,
      priceCurrent: detail.priceCurrent,
      shippingFee: detail.shippingFee,
      shippingStatus: String(sd.shippingStatus),
      shippingText: String(sd.shippingText),
      statusSignal: String(peh.statusSignal),
    });
    expect(audited.evidenceTier).toBe("E2");
    expect(audited.feeBasis).toBe("buyer_cod");
    expect(audited.comparablePriceJpy).toBeNull();
  });

  it("Yahoo Fleamarket purchased listing records verified free shipping & E2 without fabricated exact time", () => {
    const html = `
      <html><head>
        <script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
          props: {
            initialState: {
              itemsState: {
                items: {
                  item: {
                    id: "z123456789",
                    title: "S.H.Figuarts 仮面ライダークウガ",
                    price: 6800,
                    status: "SOLD",
                    isPurchased: true,
                    createDate: "2026-12-01T00:00:00Z",
                    offerCount: 2,
                    seller: { id: "s1", nickname: "taro" },
                    images: [],
                    media: [],
                  },
                },
              },
            },
          },
        })}</script>
      </head><body></body></html>
    `;
    const detail = parseYahooFleamarketDetailHtml(
      html,
      "https://paypayfleamarket.yahoo.co.jp/item/z123456789",
      "z123456789",
    );
    const sd = detail.sourceData as Record<string, unknown>;
    const peh = sd.priceEventHints as Record<string, unknown>;
    expect(peh.statusSignal).toBe("yahoo_fleamarket_purchased");
    expect(peh.hasExactSoldTime).toBe(false);
    expect(peh.offerCount).toBe(2);
    expect(detail.shippingFee).toBe(0);
  });

  it("Surugaya stockout card records store stockout & hasListedAt=false", () => {
    const html = `
      <div class="item">
        <a href="/product/detail/602012345"><span class="product-name">DX ビルドドライバー</span></a>
        <div class="item_price">
          <div class="price_teika"><strong>4,200円</strong></div>
          <p><span class="show_shipping_fee">999円以上は送料無料</span></p>
        </div>
        <span class="sold-badge">品切れ</span>
      </div>
    `;
    const results = parseSurugayaSearchHtml(
      html,
      "https://www.suruga-ya.jp/search?category=50003&search_word=ビルド",
    );
    expect(results).toHaveLength(1);
    const sd = results[0]!.detailHint!.sourceData as Record<string, unknown>;
    const peh = sd.priceEventHints as Record<string, unknown>;
    expect(peh.statusSignal).toBe("surugaya_store_stockout");
    expect(peh.hasListedAt).toBe(false);
    expect(peh.hasExactSoldTime).toBe(false);
  });
});
