// K09: Independent Structured Extraction for Product Version, Lot/Set Structure,
// Main Body, Accessories, Condition, Functionality, Shipping, Pickup Constraints,
// and Visual Evidence Gaps — plus Reproducible Sampling & Unknown-Rate Reporting.
//
// Design principles:
// - Every dimension is extracted independently with explicit evidence and status
//   ("confirmed" | "unknown" | "conflict"). Missing evidence stays "unknown" —
//   never guessed or defaulted to "complete" / "free shipping" / "working".
// - Negation scope is checked carefully:
//     * "箱のみ" / "空箱" -> packaging_or_parts_only (box_only)
//     * "箱のみ傷あり" / "箱のみスレ" -> box damage ONLY, NOT box_only!
//     * "本体なし" -> mainBody missing
//     * "どれか1点 / 任选其一" -> select_one (never multi-item lot!)
//     * "画像のものが全て" + 0 images -> completeness_unverified + image_missing

import { classifyText, extractQuantityEst } from "./classification.js";
import type { ConditionGrade } from "./types.js";

export type ExtractionFieldStatus = "confirmed" | "unknown" | "conflict";

export type ProductVersionLine =
  | "dx"
  | "csm"
  | "csg"
  | "shf_standard"
  | "shf_shinkocchou"
  | "sic"
  | "memorial"
  | "super_best"
  | "sofubi"
  | "shokugan"
  | "gashapon"
  | "unknown";

export type ReleaseEdition = "first" | "reissue" | "unknown";
export type ReleaseChannel = "retail" | "tamashii_web" | "event" | "unknown";

export type SaleStructure = "single" | "set_lot" | "select_one" | "unknown";

export type MainBodyStatus =
  | "present"
  | "missing"
  | "packaging_or_parts_only"
  | "unknown";

export type AccessoriesStatus =
  | "complete"
  | "missing_some"
  | "uncertain_check_photos"
  | "unknown";

export type FunctionalityStatus =
  | "working"
  | "untested"
  | "junk_or_broken"
  | "not_applicable"
  | "unknown";

export type ShippingPayer =
  | "seller_included"
  | "buyer_cod"
  | "fixed_fee"
  | "unknown";

export type PickupConstraint =
  | "pickup_only"
  | "pickup_preferred"
  | "delivery_available"
  | "unknown";

export type VisualEvidenceStatus =
  | "present"
  | "missing_images"
  | "photos_required_for_completeness"
  | "unknown";

export type ProductRiskFlag =
  | "box_only"
  | "box_damage_only"
  | "main_body_missing"
  | "parts_only"
  | "untested_functionality"
  | "junk_item"
  | "no_split_sale"
  | "select_one_pricing"
  | "cod_shipping"
  | "pickup_only"
  | "image_missing"
  | "completeness_unverified"
  | "version_conflict"
  | "condition_conflict";

export type StructuredProductExtractionInput = {
  id?: string;
  titleRaw: string;
  descriptionRaw?: string | null;
  conditionRaw?: string | null;
  shippingRaw?: string | null;
  shippingFee?: number | null;
  shippingStatus?: string | null;
  imageCount?: number | null;
  sourceKey?: string | null;
};

export type StructuredProductExtraction = {
  contractVersion: "k09-v1";
  version: {
    productLine: ProductVersionLine;
    releaseEdition: ReleaseEdition;
    releaseChannel: ReleaseChannel;
    status: ExtractionFieldStatus;
    conflicts: string[];
    evidence: string[];
  };
  lot: {
    saleStructure: SaleStructure;
    quantityExact: number | null;
    noSplitSale: boolean | null;
    status: ExtractionFieldStatus;
    evidence: string[];
  };
  mainBody: {
    status: MainBodyStatus;
    fieldStatus: ExtractionFieldStatus;
    evidence: string[];
  };
  accessories: {
    status: AccessoriesStatus;
    missingItems: string[];
    includedNotes: string[];
    fieldStatus: ExtractionFieldStatus;
    evidence: string[];
  };
  condition: {
    grade: ConditionGrade;
    boxDamageOnly: boolean;
    defects: string[];
    fieldStatus: ExtractionFieldStatus;
    evidence: string[];
  };
  functionality: {
    status: FunctionalityStatus;
    fieldStatus: ExtractionFieldStatus;
    evidence: string[];
  };
  shipping: {
    payer: ShippingPayer;
    feeYen: number | null;
    fieldStatus: ExtractionFieldStatus;
    evidence: string[];
  };
  pickup: {
    constraint: PickupConstraint;
    fieldStatus: ExtractionFieldStatus;
    evidence: string[];
  };
  visualEvidence: {
    imageCount: number | null;
    status: VisualEvidenceStatus;
    fieldStatus: ExtractionFieldStatus;
    evidence: string[];
  };
  riskFlags: ProductRiskFlag[];
  excludeFromCompletePriceComps: boolean;
  requiresManualReview: boolean;
  reviewReasons: string[];
};

export type ProductExtractionConfig = {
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

export function productExtractionConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): ProductExtractionConfig {
  return {
    enabled: parseBoolEnv(env, "AI_STRUCTURED_EXTRACTION_ENABLED", true),
    shadowMode: parseBoolEnv(env, "AI_STRUCTURED_EXTRACTION_SHADOW", false),
  };
}

function collectMatches(text: string, regex: RegExp): string[] {
  const flags = regex.flags.includes("g") ? regex.flags : `${regex.flags}g`;
  const globalRe = new RegExp(regex.source, flags);
  const found: string[] = [];
  for (const m of text.matchAll(globalRe)) {
    const val = m[0]?.trim();
    if (val) found.push(val);
  }
  return [...new Set(found)];
}

// --- Version / Edition patterns ---
const CSM_RE =
  /(?:\bCSM\b|COMPLETE\s+SELECTION\s+MODIFICATION|コンプリート\s*セレクション(?:\s*モディフィケーション)?)/iu;
const CSG_RE =
  /(?:\bCSG\b|COMPLETE\s+STYLE\s+GIGANTIC|コンプリート\s*スタイル\s*ギガンティック)/iu;
const DX_RE = /(?:^|[^A-Za-z0-9])(?:DX|デラックス)(?=$|[^A-Za-z0-9])/iu;
const SHINKOCCHOU_RE = /(?:真骨[彫雕](?:製法)?|SHINKOCCHOU(?:\s*SEIHOU)?)/iu;
const SHF_RE =
  /(?:S\.?\s*H\.?\s*Figuarts|S\.?\s*H\.?\s*フィギュアーツ|\bSHF\b)/iu;
const SIC_RE = /(?:^|[^\p{L}\p{N}])(?:S\.?\s*I\.?\s*C\.?|SIC極魂)(?=$|[^\p{L}\p{N}])/iu;
const MEMORIAL_RE = /(?:MEMORIAL\s*EDITION|メモリアル\s*エディション|メモリアル版|纪念版)/iu;
const SUPER_BEST_RE = /(?:SUPER\s*BEST|スーパーベスト)/iu;
const SOFUBI_RE = /(?:ソフビ|soft\s*vinyl|软胶)/iu;
const SHOKUGAN_RE = /(?:食玩|装動|SO[\s-]?DO|掌動|超動|勇動|創動)/iu;
const GASHAPON_RE = /(?:ガシャポン|ガチャポン|ガチャ|カプセルトイ|扭蛋)/iu;

const FIRST_EDITION_RE = /(?:初版|初回(?:生産|限定|版)|当時物|首次发售)/iu;
const REISSUE_EDITION_RE =
  /(?:再販|再版|再贩|二次(?:生産|生产)|復刻|复刻|リバイバル|ver\.?\s*20th|SUPER\s*BEST|スーパーベスト)/iu;

const TAMASHII_WEB_RE =
  /(?:魂(?:網|网|ウェブ|WEB)?限定|魂ウェブ商店|魂WEB商店|プレミアムバンダイ|プレバン|P-?BANDAI|魂限)/iu;
const EVENT_CHANNEL_RE =
  /(?:会場限定|イベント限定|Tamashii\s*Store限定|TNT限定|実店舗限定|活动限定)/iu;
const RETAIL_CHANNEL_RE = /(?:一般販売|一般店頭|店頭販売|通[販贩])/iu;

// --- Lot / Set / Select-One / No-Split patterns ---
const SELECT_ONE_RE =
  /(?:どれか\s*[1１]\s*[点個つ本]|お好きな\s*[1１]\s*[点個つ]|ご希望の\s*[1１]\s*[点個つ]|ランダム\s*[1１]\s*[点個]|(?:\b1\s*(?:点|個|つ)\s*(?:のみ|価格|あたり|のお値段))|(?:選べる|選択可|任意[1一][个件]|任选其一|任选[1一][个件])|バラ売り\s*[1１]\s*[点個](?:価格|値段))/iu;
const SET_LOT_RE =
  /(?:まとめ売り|セット(?:売り|販売)?|大量|コンプ(?:リート)?|全\s*\d+\s*種|\d+\s*(?:点|個|体|本|枚|箱)\s*セット|lot)/iu;
const NO_SPLIT_RE =
  /(?:バラ売り不可|ばら売り不可|バラ不可|ばら不可|単品(?:販売)?不可|分売不可|不可拆卖|不拆卖|不单卖|不可单卖)/iu;
const SPLIT_ALLOWED_RE = /(?:バラ売り(?:可|OK|対応)|ばら売り(?:可|OK|対応)|可拆卖|可单卖)/iu;

// --- Main Body vs Box-Only vs Box-Damage-Only patterns ---
// Crucial scope distinction:
//   "箱のみ傷あり" / "箱のみスレ" / "外箱のみ汚れ" -> box damage ONLY (NOT empty box!)
//   "箱のみ" / "空箱" / "外箱のみ" / "化粧箱のみ" (not followed by damage predicate) -> empty box!
const BOX_DAMAGE_ONLY_RE =
  /(?:(?:外)?箱(?:のみ|だけ)(?:に)?\s*(?:傷|キズ|スレ|擦れ|破れ|痛み|イタミ|汚れ|凹み|へこみ|ダメージ|折れ|ヤケ|劣化)|(?:外)?箱(?:に)?(?:のみ)?\s*(?:傷|キズ|スレ|破れ|痛み|イタミ|凹み|ダメージ)(?:あり|有り|があります))/iu;

const BOX_ONLY_RE =
  /(?:空箱|空き箱|(?:外箱|化粧箱|元箱|輸送箱|パッケージ|箱)(?:のみ|だけ)(?!\s*(?:に)?\s*(?:傷|キズ|スレ|擦れ|破れ|痛み|イタミ|汚れ|凹み|へこみ|ダメージ|折れ|ヤケ|劣化|なし|無し|欠品)))/iu;

const MAIN_BODY_MISSING_RE =
  /(?:(?:ベルト|フィギュア|商品|おもちゃ)?本体(?:なし|無し|欠品|は付属しません|は付きません|含まれません|抜[けき])|中身(?:なし|無し|は入っていません|欠品)|无本体|不含本体|缺本体)/iu;

const PARTS_ONLY_RE =
  /(?:(?:パーツ|部品|付属品|説明書|取扱説明書|取説|ベルト帯|バックル|サイドバックル|台座|武器|手首|蓋|電池蓋)(?:のみ|だけ)(?!\s*(?:に)?\s*(?:傷|キズ|スレ|汚れ|破損|欠品|なし|無し))|仅(?:售|含)?配件|只有配件)/iu;

const MAIN_BODY_PRESENT_RE =
  /(?:本体(?:あり|有り|付き|付属|美品|良好|未開封|未使用|完品)|新品未開封|未使用品)/iu;

// --- Accessories patterns ---
const ACCESSORIES_COMPLETE_RE =
  /(?:完品|付属品完備|欠品なし|欠品無し|欠品はありません|全て揃って|すべて揃って|パーツ完備|配件齐全)/iu;
const ACCESSORIES_PHOTO_ONLY_RE =
  /(?:画像(?:のもの|に写っているもの)が全て|写真(?:のもの|に写っているもの)が全て|画像(?:を)?ご確認|写真(?:を)?ご確認|写真参照|画像参照|現状品|现状品|以图为准)/iu;
const ACCESSORIES_MISSING_NAMED_RE =
  /([^\s、。,，/／()（）【】]{1,14}?)(?:が)?(?:欠品|なし|無し|不足|付属しません|付いていません)/gu;

// --- Functionality patterns ---
const NEGATED_JUNK_RE =
  /(?:ジャンク(?:品)?|junk|動作未確認)(?:では|じゃ)?(?:ありません|ない)/giu;
const JUNK_BROKEN_RE =
  /(?:ジャンク|junk|故障|動作不良|作動不良|音が出ない|音声が出ない|光らない|発光しない|不動|通電不可|壊れ(?:て|あり)?|液漏れ|破損あり|报废|坏件)/iu;
const UNTESTED_RE =
  /(?:動作未確認|作動未確認|通電未確認|動作チェック(?:未|してい)|未チェック|動作保証(?:なし|無し|でき)|通電のみ確認|未测试|未确认功能)/iu;
const WORKING_RE =
  /(?:動作確認済(?:み)?|作動確認済(?:み)?|通電[・、\s]*動作確認済|発光[・、\s]*音声確認済|正常(?:に)?動作|音[・、\s]*光(?:ともに)?確認済|功能正常|已测正常)/iu;

// --- Shipping patterns ---
const SHIPPING_SELLER_RE =
  /(?:送料込み|送料無料|出品者負担|無料配送|包邮)/iu;
const SHIPPING_COD_RE =
  /(?:着払い|購入者負担|送料別|送料落札者負担|到付)/iu;

// --- Pickup constraint patterns ---
const PICKUP_ONLY_RE =
  /(?:引取限定|引き取り限定|直接引取(?:限定|のみ)|直接引き取り(?:限定|のみ)|手渡し(?:限定|のみ)|発送不可|配送不可|引き取りに来られる方限定|仅限自提|不发货)/iu;
const PICKUP_PREFERRED_RE =
  /(?:直接引き取り(?:可|歓迎|OK)|手渡し(?:可|歓迎|OK)|自提可)/iu;
const DELIVERY_AVAILABLE_RE =
  /(?:匿名配送|らくらくメルカリ便|ゆうゆうメルカリ便|ゆうパック|宅急便|ヤマト運輸|佐川急便|定形外|クリックポスト|ネコポス|発送(?:します|予定|可能))/iu;

// --- Visual Evidence patterns ---
const TEXT_IMAGE_MISSING_RE =
  /(?:画像なし|画像無し|写真なし|写真無し|実物写真(?:なし|無し)|参考画像のみ|イメージ画像のみ|無画像|无实物图|缺图|图片缺失)/iu;

// --- Defect patterns ---
const DEFECT_RE =
  /(?:塗装剥げ|色移り|傷あり|キズあり|スレあり|汚れあり|破損|割れ|折れ|ヒビ|欠け|ベタつき|ベタ付き|ヤケ|日焼け|黄ばみ|サビ|錆|液漏れ)/gu;

export function extractStructuredProductFacts(
  input: StructuredProductExtractionInput,
): StructuredProductExtraction {
  const title = input.titleRaw.normalize("NFKC").trim();
  const desc = (input.descriptionRaw ?? "").normalize("NFKC").trim();
  const cond = (input.conditionRaw ?? "").normalize("NFKC").trim();
  const shipText = (input.shippingRaw ?? "").normalize("NFKC").trim();
  const fullText = [title, desc, cond, shipText].filter(Boolean).join("\n");
  const fullTextNoNegatedJunk = fullText.replace(NEGATED_JUNK_RE, " ");

  const riskFlags = new Set<ProductRiskFlag>();
  const reviewReasons: string[] = [];

  // =========================================================================
  // 1. Version (Product Line, Release Edition, Release Channel)
  // =========================================================================
  const versionEvidence: string[] = [];
  const versionConflicts: string[] = [];
  const hasCsm = CSM_RE.test(fullText);
  const hasCsg = CSG_RE.test(fullText);
  const hasDx = DX_RE.test(fullText);
  const hasShinkocchou = SHINKOCCHOU_RE.test(fullText);
  const hasShf = SHF_RE.test(fullText);
  const hasSic = SIC_RE.test(fullText);
  const hasMemorial = MEMORIAL_RE.test(fullText);
  const hasSuperBest = SUPER_BEST_RE.test(fullText);
  const hasSofubi = SOFUBI_RE.test(fullText);
  const hasShokugan = SHOKUGAN_RE.test(fullText);
  const hasGashapon = GASHAPON_RE.test(fullText);

  let productLine: ProductVersionLine = "unknown";
  const isSetOrLotText = SET_LOT_RE.test(fullText);

  if (hasCsm && hasDx && !isSetOrLotText) {
    versionConflicts.push("csm_vs_dx_conflict");
    riskFlags.add("version_conflict");
    reviewReasons.push("version:DX与CSM冲突");
  }

  if (hasCsm) {
    productLine = "csm";
    versionEvidence.push(...collectMatches(fullText, CSM_RE));
  } else if (hasCsg) {
    productLine = "csg";
    versionEvidence.push(...collectMatches(fullText, CSG_RE));
  } else if (hasShinkocchou) {
    productLine = "shf_shinkocchou";
    versionEvidence.push(...collectMatches(fullText, SHINKOCCHOU_RE));
  } else if (hasShf) {
    productLine = "shf_standard";
    versionEvidence.push(...collectMatches(fullText, SHF_RE));
  } else if (hasSic) {
    productLine = "sic";
    versionEvidence.push(...collectMatches(fullText, SIC_RE));
  } else if (hasMemorial) {
    productLine = "memorial";
    versionEvidence.push(...collectMatches(fullText, MEMORIAL_RE));
  } else if (hasSuperBest) {
    productLine = "super_best";
    versionEvidence.push(...collectMatches(fullText, SUPER_BEST_RE));
  } else if (hasDx) {
    productLine = "dx";
    versionEvidence.push(...collectMatches(fullText, DX_RE));
  } else if (hasShokugan) {
    productLine = "shokugan";
    versionEvidence.push(...collectMatches(fullText, SHOKUGAN_RE));
  } else if (hasGashapon) {
    productLine = "gashapon";
    versionEvidence.push(...collectMatches(fullText, GASHAPON_RE));
  } else if (hasSofubi) {
    productLine = "sofubi";
    versionEvidence.push(...collectMatches(fullText, SOFUBI_RE));
  }

  const hasFirst = FIRST_EDITION_RE.test(fullText);
  const hasReissue = REISSUE_EDITION_RE.test(fullText);
  let releaseEdition: ReleaseEdition = "unknown";
  if (hasFirst && hasReissue && !isSetOrLotText) {
    versionConflicts.push("first_vs_reissue_conflict");
    riskFlags.add("version_conflict");
    reviewReasons.push("version:初版与再版冲突");
  } else if (hasReissue) {
    releaseEdition = "reissue";
    versionEvidence.push(...collectMatches(fullText, REISSUE_EDITION_RE));
  } else if (hasFirst) {
    releaseEdition = "first";
    versionEvidence.push(...collectMatches(fullText, FIRST_EDITION_RE));
  }

  let releaseChannel: ReleaseChannel = "unknown";
  if (TAMASHII_WEB_RE.test(fullText)) {
    releaseChannel = "tamashii_web";
    versionEvidence.push(...collectMatches(fullText, TAMASHII_WEB_RE));
  } else if (EVENT_CHANNEL_RE.test(fullText)) {
    releaseChannel = "event";
    versionEvidence.push(...collectMatches(fullText, EVENT_CHANNEL_RE));
  } else if (RETAIL_CHANNEL_RE.test(fullText)) {
    releaseChannel = "retail";
    versionEvidence.push(...collectMatches(fullText, RETAIL_CHANNEL_RE));
  }

  const versionStatus: ExtractionFieldStatus =
    versionConflicts.length > 0
      ? "conflict"
      : productLine !== "unknown" ||
          releaseEdition !== "unknown" ||
          releaseChannel !== "unknown"
        ? "confirmed"
        : "unknown";

  // =========================================================================
  // 2. Lot / Set Structure, Exact Quantity & Split-Sale Constraint
  // =========================================================================
  const lotEvidence: string[] = [];
  const isSelectOne = SELECT_ONE_RE.test(fullText);
  const rawQty = extractQuantityEst(fullText);
  let saleStructure: SaleStructure = "unknown";
  let quantityExact: number | null = rawQty ?? null;

  if (isSelectOne) {
    saleStructure = "select_one";
    // Crucial: "どれか1点 / 任选其一" means buyer only receives 1 item even if
    // the photo/title lists 5 models; never treat it as a multi-item lot!
    quantityExact = 1;
    lotEvidence.push(...collectMatches(fullText, SELECT_ONE_RE));
    riskFlags.add("select_one_pricing");
    reviewReasons.push("lot:任选其一单件定价，禁止按整套比价");
  } else if (isSetOrLotText || (rawQty != null && rawQty >= 2)) {
    saleStructure = "set_lot";
    lotEvidence.push(...collectMatches(fullText, SET_LOT_RE));
  } else if (rawQty === 1 || /単品|1点|1個|1体/u.test(fullText)) {
    saleStructure = "single";
    quantityExact = 1;
  }

  let noSplitSale: boolean | null = null;
  if (NO_SPLIT_RE.test(fullText)) {
    noSplitSale = true;
    lotEvidence.push(...collectMatches(fullText, NO_SPLIT_RE));
    riskFlags.add("no_split_sale");
  } else if (SPLIT_ALLOWED_RE.test(fullText)) {
    noSplitSale = false;
    lotEvidence.push(...collectMatches(fullText, SPLIT_ALLOWED_RE));
  }

  const lotStatus: ExtractionFieldStatus =
    saleStructure !== "unknown" ||
    quantityExact != null ||
    noSplitSale != null
      ? "confirmed"
      : "unknown";

  // =========================================================================
  // 3. Main Body (箱のみ vs 箱のみ傷あり vs 本体なし vs パーツのみ)
  // =========================================================================
  const mainBodyEvidence: string[] = [];
  const hasBoxDamageOnly = BOX_DAMAGE_ONLY_RE.test(fullText);
  const textWithoutBoxDamage = fullText.replace(
    new RegExp(BOX_DAMAGE_ONLY_RE.source, "giu"),
    " ",
  );
  const hasBoxOnly = BOX_ONLY_RE.test(textWithoutBoxDamage);
  const hasMainBodyMissing = MAIN_BODY_MISSING_RE.test(fullText);
  const hasPartsOnly = PARTS_ONLY_RE.test(fullText);
  const hasMainBodyPresent = MAIN_BODY_PRESENT_RE.test(fullText);

  let mainBodyStatus: MainBodyStatus = "unknown";
  if (hasBoxOnly) {
    mainBodyEvidence.push(
      ...collectMatches(textWithoutBoxDamage, BOX_ONLY_RE),
    );
    riskFlags.add("box_only");
    reviewReasons.push("mainBody:仅外箱/空箱");
  }
  if (hasMainBodyMissing) {
    mainBodyStatus = "missing";
    mainBodyEvidence.push(...collectMatches(fullText, MAIN_BODY_MISSING_RE));
    riskFlags.add("main_body_missing");
    reviewReasons.push("mainBody:本体缺失");
  } else if (hasBoxOnly) {
    mainBodyStatus = "packaging_or_parts_only";
  } else if (hasPartsOnly) {
    mainBodyStatus = "packaging_or_parts_only";
    mainBodyEvidence.push(...collectMatches(fullText, PARTS_ONLY_RE));
    riskFlags.add("parts_only");
    reviewReasons.push("mainBody:仅配件/说明书");
  } else if (hasMainBodyPresent) {
    mainBodyStatus = "present";
    mainBodyEvidence.push(...collectMatches(fullText, MAIN_BODY_PRESENT_RE));
  } else if (hasBoxDamageOnly) {
    // "箱のみ傷あり" means ONLY the box has scratches — the item itself is NOT an empty box!
    mainBodyStatus = "present";
    mainBodyEvidence.push(...collectMatches(fullText, BOX_DAMAGE_ONLY_RE));
  }

  const mainBodyFieldStatus: ExtractionFieldStatus =
    mainBodyStatus === "unknown" ? "unknown" : "confirmed";

  // =========================================================================
  // 4. Accessories (Complete vs Missing Named Parts vs Photo-Dependent)
  // =========================================================================
  const accessoriesEvidence: string[] = [];
  const missingItems: string[] = [];
  const includedNotes: string[] = [];

  for (const match of fullText.matchAll(ACCESSORIES_MISSING_NAMED_RE)) {
    const rawPart = match[1]?.trim() ?? "";
    if (
      !rawPart ||
      /(?:汚れ|傷|キズ|破損|故障|欠品|問題|使用感|目立った|タバコ|喫煙|ペット|本体|中身|画像|写真|動作保証|保証|送料|発送|コメント)/u.test(
        rawPart,
      )
    ) {
      continue;
    }
    missingItems.push(rawPart);
    accessoriesEvidence.push(match[0].trim());
  }
  const uniqueMissingItems = [...new Set(missingItems)];

  let accessoriesStatus: AccessoriesStatus = "unknown";
  if (uniqueMissingItems.length > 0 || /欠品(?:あり|有り)/u.test(fullText)) {
    accessoriesStatus = "missing_some";
    if (/欠品(?:あり|有り)/u.test(fullText)) {
      accessoriesEvidence.push("欠品あり");
    }
  } else if (ACCESSORIES_COMPLETE_RE.test(fullText)) {
    accessoriesStatus = "complete";
    const completeHits = collectMatches(fullText, ACCESSORIES_COMPLETE_RE);
    accessoriesEvidence.push(...completeHits);
    includedNotes.push(...completeHits);
  } else if (ACCESSORIES_PHOTO_ONLY_RE.test(fullText)) {
    accessoriesStatus = "uncertain_check_photos";
    accessoriesEvidence.push(...collectMatches(fullText, ACCESSORIES_PHOTO_ONLY_RE));
    riskFlags.add("completeness_unverified");
  }

  const accessoriesFieldStatus: ExtractionFieldStatus =
    accessoriesStatus === "unknown" ? "unknown" : "confirmed";

  // =========================================================================
  // 5. Condition (Independent of functionality; distinguishes box_damage_only)
  // =========================================================================
  const baseClassification = classifyText(title, desc, cond);
  const conditionEvidence: string[] = [];
  const defects = collectMatches(fullTextNoNegatedJunk, DEFECT_RE);

  let conditionGrade: ConditionGrade = baseClassification.conditionGrade;
  if (hasBoxDamageOnly) {
    riskFlags.add("box_damage_only");
    conditionEvidence.push(...collectMatches(fullText, BOX_DAMAGE_ONLY_RE));
    // If the ONLY damage mentioned is on the box and unopened/like_new is stated,
    // keep condition grade accurate instead of downgrading to junk.
    if (/未開封|新品|未使用/u.test(fullText) && conditionGrade === "stained_or_damaged") {
      conditionGrade = "like_new";
    }
  }
  if (defects.length > 0) conditionEvidence.push(...defects);
  if (cond) conditionEvidence.push(cond);

  const hasConditionConflict =
    baseClassification.conflicts.includes("condition_text_conflict") ||
    (/未開封|新品/u.test(title) && (hasBoxOnly || hasMainBodyMissing));
  if (hasConditionConflict) {
    riskFlags.add("condition_conflict");
    reviewReasons.push("condition:标题与描述品相冲突");
  }

  const conditionFieldStatus: ExtractionFieldStatus = hasConditionConflict
    ? "conflict"
    : conditionGrade !== "unknown" || hasBoxDamageOnly
      ? "confirmed"
      : "unknown";

  // =========================================================================
  // 6. Functionality (working vs untested vs junk_or_broken — strictly separate!)
  // =========================================================================
  const functionalityEvidence: string[] = [];
  let functionalityStatus: FunctionalityStatus = "unknown";

  if (JUNK_BROKEN_RE.test(fullTextNoNegatedJunk)) {
    functionalityStatus = "junk_or_broken";
    functionalityEvidence.push(
      ...collectMatches(fullTextNoNegatedJunk, JUNK_BROKEN_RE),
    );
    riskFlags.add("junk_item");
    reviewReasons.push("functionality:ジャンク/故障");
  } else if (UNTESTED_RE.test(fullTextNoNegatedJunk)) {
    functionalityStatus = "untested";
    functionalityEvidence.push(
      ...collectMatches(fullTextNoNegatedJunk, UNTESTED_RE),
    );
    riskFlags.add("untested_functionality");
    reviewReasons.push("functionality:動作未確認");
  } else if (WORKING_RE.test(fullText)) {
    functionalityStatus = "working";
    functionalityEvidence.push(...collectMatches(fullText, WORKING_RE));
  }

  const functionalityFieldStatus: ExtractionFieldStatus =
    functionalityStatus === "unknown" ? "unknown" : "confirmed";

  // =========================================================================
  // 7. Shipping (Verified 0 vs fixed fee vs buyer COD vs unknown — never guess 0!)
  // =========================================================================
  const shippingEvidence: string[] = [];
  let shippingPayer: ShippingPayer = "unknown";
  let shippingFeeYen: number | null =
    typeof input.shippingFee === "number" && Number.isFinite(input.shippingFee)
      ? input.shippingFee
      : null;

  if (
    SHIPPING_COD_RE.test(fullText) ||
    input.shippingStatus === "cod" ||
    input.shippingStatus === "buyer_paid"
  ) {
    shippingPayer = "buyer_cod";
    shippingEvidence.push(
      ...collectMatches(fullText, SHIPPING_COD_RE),
      ...(input.shippingStatus ? [input.shippingStatus] : []),
    );
    riskFlags.add("cod_shipping");
  } else if (
    shippingFeeYen === 0 ||
    SHIPPING_SELLER_RE.test(fullText) ||
    input.shippingStatus === "free"
  ) {
    shippingPayer = "seller_included";
    shippingFeeYen = 0;
    shippingEvidence.push(
      ...collectMatches(fullText, SHIPPING_SELLER_RE),
      ...(input.shippingFee === 0 ? ["shippingFee=0"] : []),
    );
  } else if (shippingFeeYen != null && shippingFeeYen > 0) {
    shippingPayer = "fixed_fee";
    shippingEvidence.push(`shippingFee=${shippingFeeYen}`);
  }

  const shippingFieldStatus: ExtractionFieldStatus =
    shippingPayer === "unknown" ? "unknown" : "confirmed";

  // =========================================================================
  // 8. Pickup Constraint (No personal address exported!)
  // =========================================================================
  const pickupEvidence: string[] = [];
  let pickupConstraint: PickupConstraint = "unknown";
  if (PICKUP_ONLY_RE.test(fullText)) {
    pickupConstraint = "pickup_only";
    pickupEvidence.push(...collectMatches(fullText, PICKUP_ONLY_RE));
    riskFlags.add("pickup_only");
    reviewReasons.push("pickup:仅限自提/不可邮寄");
  } else if (PICKUP_PREFERRED_RE.test(fullText)) {
    pickupConstraint = "pickup_preferred";
    pickupEvidence.push(...collectMatches(fullText, PICKUP_PREFERRED_RE));
  } else if (DELIVERY_AVAILABLE_RE.test(fullText)) {
    pickupConstraint = "delivery_available";
    pickupEvidence.push(...collectMatches(fullText, DELIVERY_AVAILABLE_RE));
  }

  const pickupFieldStatus: ExtractionFieldStatus =
    pickupConstraint === "unknown" ? "unknown" : "confirmed";

  // =========================================================================
  // 9. Visual Evidence / Missing Images
  // =========================================================================
  const visualEvidenceNotes: string[] = [];
  const imageCount =
    typeof input.imageCount === "number" &&
    Number.isFinite(input.imageCount) &&
    input.imageCount >= 0
      ? Math.floor(input.imageCount)
      : null;

  let visualStatus: VisualEvidenceStatus = "unknown";
  if (imageCount === 0 || TEXT_IMAGE_MISSING_RE.test(fullText)) {
    visualStatus = "missing_images";
    if (imageCount === 0) visualEvidenceNotes.push("imageCount=0");
    visualEvidenceNotes.push(...collectMatches(fullText, TEXT_IMAGE_MISSING_RE));
    riskFlags.add("image_missing");
    reviewReasons.push("visual:图片缺失");
  } else if (accessoriesStatus === "uncertain_check_photos") {
    visualStatus = "photos_required_for_completeness";
    visualEvidenceNotes.push("completeness_depends_on_photos");
  } else if (imageCount != null && imageCount > 0) {
    visualStatus = "present";
    visualEvidenceNotes.push(`imageCount=${imageCount}`);
  }

  const visualFieldStatus: ExtractionFieldStatus =
    visualStatus === "unknown" ? "unknown" : "confirmed";

  const flagList = [...riskFlags];
  const excludeFromCompletePriceComps = flagList.some((flag) =>
    [
      "box_only",
      "main_body_missing",
      "parts_only",
      "select_one_pricing",
      "junk_item",
    ].includes(flag),
  );

  const requiresManualReview =
    excludeFromCompletePriceComps ||
    flagList.some((flag) =>
      [
        "untested_functionality",
        "pickup_only",
        "image_missing",
        "version_conflict",
        "condition_conflict",
      ].includes(flag),
    );

  return {
    contractVersion: "k09-v1",
    version: {
      productLine,
      releaseEdition,
      releaseChannel,
      status: versionStatus,
      conflicts: versionConflicts,
      evidence: [...new Set(versionEvidence)],
    },
    lot: {
      saleStructure,
      quantityExact,
      noSplitSale,
      status: lotStatus,
      evidence: [...new Set(lotEvidence)],
    },
    mainBody: {
      status: mainBodyStatus,
      fieldStatus: mainBodyFieldStatus,
      evidence: [...new Set(mainBodyEvidence)],
    },
    accessories: {
      status: accessoriesStatus,
      missingItems: uniqueMissingItems,
      includedNotes: [...new Set(includedNotes)],
      fieldStatus: accessoriesFieldStatus,
      evidence: [...new Set(accessoriesEvidence)],
    },
    condition: {
      grade: conditionGrade,
      boxDamageOnly: hasBoxDamageOnly,
      defects,
      fieldStatus: conditionFieldStatus,
      evidence: [...new Set(conditionEvidence)],
    },
    functionality: {
      status: functionalityStatus,
      fieldStatus: functionalityFieldStatus,
      evidence: [...new Set(functionalityEvidence)],
    },
    shipping: {
      payer: shippingPayer,
      feeYen: shippingFeeYen,
      fieldStatus: shippingFieldStatus,
      evidence: [...new Set(shippingEvidence)],
    },
    pickup: {
      constraint: pickupConstraint,
      fieldStatus: pickupFieldStatus,
      evidence: [...new Set(pickupEvidence)],
    },
    visualEvidence: {
      imageCount,
      status: visualStatus,
      fieldStatus: visualFieldStatus,
      evidence: [...new Set(visualEvidenceNotes)],
    },
    riskFlags: flagList,
    excludeFromCompletePriceComps,
    requiresManualReview,
    reviewReasons: [...new Set(reviewReasons)],
  };
}

export type ExtractionBatchEvaluationReport = {
  seed: string;
  totalItems: number;
  sampledCount: number;
  sampledIds: string[];
  perFieldUnknownRate: {
    versionLine: number;
    releaseEdition: number;
    lotSaleStructure: number;
    mainBody: number;
    accessories: number;
    condition: number;
    functionality: number;
    shipping: number;
    pickup: number;
    visualEvidence: number;
  };
  riskFlagCounts: Partial<Record<ProductRiskFlag, number>>;
  excludedFromCompleteCompsCount: number;
  requiresManualReviewCount: number;
};

function deterministicHash(seed: string, key: string): number {
  let h = 2166136261 >>> 0;
  const text = `${seed}:${key}`;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

/**
 * Reproducible sampling and unknown-rate evaluation across a listing dataset.
 * Given identical items and `seed`, produces byte-for-byte identical sampled IDs
 * and per-field unknown rates.
 */
export function evaluateExtractionBatchMetrics(
  items: readonly StructuredProductExtractionInput[],
  options: { seed?: string; sampleSize?: number } = {},
): ExtractionBatchEvaluationReport {
  const seed = options.seed ?? "k09-default-seed";
  const totalItems = items.length;
  const sampleSize = Math.min(
    totalItems,
    Math.max(0, Math.floor(options.sampleSize ?? totalItems)),
  );

  const ranked = items
    .map((item, idx) => ({
      id: item.id ?? `row-${idx}`,
      item,
      hash: deterministicHash(seed, item.id ?? `row-${idx}:${item.titleRaw}`),
    }))
    .sort((a, b) => a.hash - b.hash || a.id.localeCompare(b.id));

  const sampled = ranked.slice(0, sampleSize);
  const extracted = sampled.map((entry) => ({
    id: entry.id,
    result: extractStructuredProductFacts(entry.item),
  }));

  const denom = Math.max(1, extracted.length);
  const rate = (predicate: (r: StructuredProductExtraction) => boolean) =>
    extracted.length === 0
      ? 0
      : Number(
          (
            extracted.filter((e) => predicate(e.result)).length / denom
          ).toFixed(4),
        );

  const riskFlagCounts: Partial<Record<ProductRiskFlag, number>> = {};
  let excludedFromCompleteCompsCount = 0;
  let requiresManualReviewCount = 0;

  for (const { result } of extracted) {
    if (result.excludeFromCompletePriceComps) excludedFromCompleteCompsCount += 1;
    if (result.requiresManualReview) requiresManualReviewCount += 1;
    for (const flag of result.riskFlags) {
      riskFlagCounts[flag] = (riskFlagCounts[flag] ?? 0) + 1;
    }
  }

  return {
    seed,
    totalItems,
    sampledCount: extracted.length,
    sampledIds: extracted.map((e) => e.id),
    perFieldUnknownRate: {
      versionLine: rate((r) => r.version.productLine === "unknown"),
      releaseEdition: rate((r) => r.version.releaseEdition === "unknown"),
      lotSaleStructure: rate((r) => r.lot.saleStructure === "unknown"),
      mainBody: rate((r) => r.mainBody.status === "unknown"),
      accessories: rate((r) => r.accessories.status === "unknown"),
      condition: rate((r) => r.condition.grade === "unknown"),
      functionality: rate((r) => r.functionality.status === "unknown"),
      shipping: rate((r) => r.shipping.payer === "unknown"),
      pickup: rate((r) => r.pickup.constraint === "unknown"),
      visualEvidence: rate((r) => r.visualEvidence.status === "unknown"),
    },
    riskFlagCounts,
    excludedFromCompleteCompsCount,
    requiresManualReviewCount,
  };
}
