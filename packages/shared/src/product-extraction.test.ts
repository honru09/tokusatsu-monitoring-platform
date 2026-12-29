import { describe, expect, it } from "vitest";
import {
  evaluateExtractionBatchMetrics,
  extractStructuredProductFacts,
  productExtractionConfigFromEnv,
} from "./product-extraction.js";

describe("K09 structured version, set, and risk extraction", () => {
  it("distinguishes DX vs CSM and flags single-item DX+CSM conflict", () => {
    const dx = extractStructuredProductFacts({
      titleRaw: "仮面ライダー555 DX ファイズドライバー 動作確認済み 送料込み",
      imageCount: 4,
    });
    expect(dx.version.productLine).toBe("dx");
    expect(dx.version.status).toBe("confirmed");
    expect(dx.functionality.status).toBe("working");
    expect(dx.shipping.payer).toBe("seller_included");
    expect(dx.shipping.feeYen).toBe(0);
    expect(dx.excludeFromCompletePriceComps).toBe(false);

    const csm = extractStructuredProductFacts({
      titleRaw: "CSM ファイズドライバー 魂ウェブ商店限定 完品",
      imageCount: 6,
    });
    expect(csm.version.productLine).toBe("csm");
    expect(csm.version.releaseChannel).toBe("tamashii_web");
    expect(csm.accessories.status).toBe("complete");

    const conflict = extractStructuredProductFacts({
      titleRaw: "CSM DX ファイズドライバー 単品",
      imageCount: 2,
    });
    expect(conflict.version.status).toBe("conflict");
    expect(conflict.riskFlags).toContain("version_conflict");
    expect(conflict.requiresManualReview).toBe(true);
  });

  it("distinguishes standard S.H.Figuarts vs 真骨彫 and 初版 vs 再版", () => {
    const standardShf = extractStructuredProductFacts({
      titleRaw: "S.H.Figuarts 仮面ライダークウガ マイティフォーム 初版 未開封",
      imageCount: 3,
    });
    expect(standardShf.version.productLine).toBe("shf_standard");
    expect(standardShf.version.releaseEdition).toBe("first");
    expect(standardShf.condition.grade).toBe("new_sealed");

    const shinkocchouReissue = extractStructuredProductFacts({
      titleRaw: "S.H.Figuarts 真骨彫製法 仮面ライダーカブト 再販",
      imageCount: 5,
    });
    expect(shinkocchouReissue.version.productLine).toBe("shf_shinkocchou");
    expect(shinkocchouReissue.version.releaseEdition).toBe("reissue");

    const reissueZh = extractStructuredProductFacts({
      titleRaw: "S.H.Figuarts 真骨雕 假面骑士空我 再版",
      imageCount: 2,
    });
    expect(reissueZh.version.productLine).toBe("shf_shinkocchou");
    expect(reissueZh.version.releaseEdition).toBe("reissue");
  });

  it("strictly separates 箱のみ (empty box) from 箱のみ傷あり (box cosmetic wear only)", () => {
    const boxOnly = extractStructuredProductFacts({
      titleRaw: "CSM ファイズギア 箱のみ",
      descriptionRaw: "外箱のみの販売です。着払いにて発送します。",
      imageCount: 2,
    });
    expect(boxOnly.mainBody.status).toBe("packaging_or_parts_only");
    expect(boxOnly.riskFlags).toContain("box_only");
    expect(boxOnly.riskFlags).toContain("cod_shipping");
    expect(boxOnly.shipping.payer).toBe("buyer_cod");
    expect(boxOnly.excludeFromCompletePriceComps).toBe(true);
    expect(boxOnly.requiresManualReview).toBe(true);

    const boxDamageOnly = extractStructuredProductFacts({
      titleRaw: "DX ビルドドライバー 未開封 箱のみ傷あり",
      descriptionRaw: "箱のみ傷ありですが、本体は新品未開封です。",
      imageCount: 4,
    });
    expect(boxDamageOnly.mainBody.status).toBe("present");
    expect(boxDamageOnly.condition.boxDamageOnly).toBe(true);
    expect(boxDamageOnly.riskFlags).toContain("box_damage_only");
    expect(boxDamageOnly.riskFlags).not.toContain("box_only");
    expect(boxDamageOnly.excludeFromCompletePriceComps).toBe(false);
  });

  it("extracts 本体なし, 動作未確認, and ジャンク independently", () => {
    const missingBody = extractStructuredProductFacts({
      titleRaw: "CSM ダブルドライバー 本体なし 説明書・箱のみ",
      imageCount: 3,
    });
    expect(missingBody.mainBody.status).toBe("missing");
    expect(missingBody.riskFlags).toContain("main_body_missing");
    expect(missingBody.riskFlags).toContain("box_only");
    expect(missingBody.excludeFromCompletePriceComps).toBe(true);

    const untested = extractStructuredProductFacts({
      titleRaw: "DX ゼロワンドライバー 中古 動作未確認",
      descriptionRaw: "電池がないため動作未確認です。ベルト止め欠品。",
      imageCount: 3,
    });
    expect(untested.functionality.status).toBe("untested");
    expect(untested.riskFlags).toContain("untested_functionality");
    expect(untested.riskFlags).not.toContain("junk_item");
    expect(untested.accessories.status).toBe("missing_some");
    expect(untested.accessories.missingItems).toContain("ベルト止め");
    expect(untested.requiresManualReview).toBe(true);

    const junk = extractStructuredProductFacts({
      titleRaw: "DX ジオウドライバー ジャンク 音が出ない",
      imageCount: 2,
    });
    expect(junk.functionality.status).toBe("junk_or_broken");
    expect(junk.riskFlags).toContain("junk_item");
    expect(junk.excludeFromCompletePriceComps).toBe(true);
  });

  it("extracts バラ売り不可, 任选其一 (select_one), pickup_only, and 图片缺失 independently", () => {
    const noSplit = extractStructuredProductFacts({
      titleRaw: "仮面ライダー DX ベルト 3点セット バラ売り不可",
      descriptionRaw: "匿名配送でお送りします。",
      shippingFee: 850,
      imageCount: 5,
    });
    expect(noSplit.lot.saleStructure).toBe("set_lot");
    expect(noSplit.lot.quantityExact).toBe(3);
    expect(noSplit.lot.noSplitSale).toBe(true);
    expect(noSplit.riskFlags).toContain("no_split_sale");
    expect(noSplit.shipping.payer).toBe("fixed_fee");
    expect(noSplit.shipping.feeYen).toBe(850);
    expect(noSplit.pickup.constraint).toBe("delivery_available");

    const selectOneJa = extractStructuredProductFacts({
      titleRaw: "仮面ライダー ソフビ 5体の中からどれか1点 選べる",
      descriptionRaw: "価格は1点あたりの金額です。",
      imageCount: 4,
    });
    expect(selectOneJa.lot.saleStructure).toBe("select_one");
    expect(selectOneJa.lot.quantityExact).toBe(1);
    expect(selectOneJa.riskFlags).toContain("select_one_pricing");
    expect(selectOneJa.excludeFromCompletePriceComps).toBe(true);

    const selectOneZh = extractStructuredProductFacts({
      titleRaw: "假面骑士 变身道具 任选其一",
      imageCount: 3,
    });
    expect(selectOneZh.lot.saleStructure).toBe("select_one");
    expect(selectOneZh.lot.quantityExact).toBe(1);
    expect(selectOneZh.riskFlags).toContain("select_one_pricing");

    const pickupAndMissingImg = extractStructuredProductFacts({
      titleRaw: "仮面ライダー 変身ベルト 大量セット 引取限定",
      descriptionRaw: "直接引き取り限定、発送不可。実物写真なし。画像のものが全てです。",
      imageCount: 0,
    });
    expect(pickupAndMissingImg.pickup.constraint).toBe("pickup_only");
    expect(pickupAndMissingImg.riskFlags).toContain("pickup_only");
    expect(pickupAndMissingImg.visualEvidence.status).toBe("missing_images");
    expect(pickupAndMissingImg.riskFlags).toContain("image_missing");
    expect(pickupAndMissingImg.accessories.status).toBe("uncertain_check_photos");
    expect(pickupAndMissingImg.shipping.payer).toBe("unknown");
    expect(pickupAndMissingImg.shipping.feeYen).toBeNull();
    expect(pickupAndMissingImg.requiresManualReview).toBe(true);
  });

  it("produces 100% reproducible sampling and per-field unknown rates", () => {
    const dataset = [
      { id: "s1", titleRaw: "DX ファイズドライバー 動作確認済み 送料込み", imageCount: 4 },
      { id: "s2", titleRaw: "CSM ダブルドライバー 箱のみ 着払い", imageCount: 2 },
      { id: "s3", titleRaw: "S.H.Figuarts 真骨彫 カブト 再販", imageCount: 3 },
      { id: "s4", titleRaw: "特撮 おもちゃ", imageCount: 0 },
      { id: "s5", titleRaw: "仮面ライダー 動作未確認 バラ売り不可 3点セット", imageCount: 3 },
      { id: "s6", titleRaw: "ソフビ どれか1点 引取限定", imageCount: 1 },
    ];

    const reportA = evaluateExtractionBatchMetrics(dataset, {
      seed: "k09-audit-2026-12-29",
      sampleSize: 4,
    });
    const reportB = evaluateExtractionBatchMetrics(dataset, {
      seed: "k09-audit-2026-12-29",
      sampleSize: 4,
    });

    expect(reportA).toEqual(reportB);
    expect(reportA.sampledCount).toBe(4);
    expect(reportA.sampledIds).toHaveLength(4);

    const fullReport = evaluateExtractionBatchMetrics(dataset, {
      seed: "k09-full",
    });
    expect(fullReport.totalItems).toBe(6);
    expect(fullReport.perFieldUnknownRate.versionLine).toBeGreaterThan(0);
    expect(fullReport.perFieldUnknownRate.shipping).toBeGreaterThan(0);
    expect(fullReport.riskFlagCounts.box_only).toBe(1);
    expect(fullReport.riskFlagCounts.untested_functionality).toBe(1);
    expect(fullReport.riskFlagCounts.no_split_sale).toBe(1);
    expect(fullReport.riskFlagCounts.select_one_pricing).toBe(1);
    expect(fullReport.riskFlagCounts.pickup_only).toBe(1);
    expect(fullReport.riskFlagCounts.image_missing).toBe(1);
    expect(fullReport.excludedFromCompleteCompsCount).toBe(2);

    expect(
      productExtractionConfigFromEnv({
        AI_STRUCTURED_EXTRACTION_ENABLED: "true",
        AI_STRUCTURED_EXTRACTION_SHADOW: "true",
      }),
    ).toEqual({ enabled: true, shadowMode: true });
  });
});
