import { describe, expect, it } from "vitest";
import {
  deduplicatePhysicalUnitsForPricing,
  detectVersionConflictChain,
  entityLayeringConfigFromEnv,
  evaluatePhysicalUnitLink,
  recallProductNeighbors,
  type LayerableListing,
  type PhysicalUnitLinkRecord,
} from "./index.js";

function makeListing(
  overrides: Partial<LayerableListing> & Pick<LayerableListing, "id">,
): LayerableListing {
  return {
    sourceKey: "mercari",
    sourceItemId: `src-${overrides.id}`,
    productId: "prod-faiz-csm",
    titleRaw: "CSM ファイズドライバー 仮面ライダー555",
    sellerId: "seller-a",
    sellerName: "rider_shop_a",
    sellerType: "individual",
    priceCurrent: 28_000,
    shippingFee: 0,
    conditionGrade: "used",
    status: "active",
    franchiseKey: "KAMEN_RIDER",
    seriesKey: "KAMEN_RIDER_FAIZ",
    toyTypeKey: "dx_belt",
    productLine: "csm",
    releaseEdition: "unknown",
    saleStructure: "single",
    mainBodyStatus: "present",
    functionalityStatus: "working",
    quantityEst: 1,
    detectedAt: "2026-12-20T00:00:00.000Z",
    lastSeenAt: "2026-12-20T00:00:00.000Z",
    ...overrides,
  };
}

describe("K10: product vs physical-unit entity layering", () => {
  it("detects same-seller relist within window as reversible physical-unit link (shadow default)", () => {
    const older = makeListing({
      id: "old-1",
      status: "ended",
      detectedAt: "2026-12-01T00:00:00.000Z",
      imageHashes: ["phash-unique-9981"],
    });
    const relisted = makeListing({
      id: "new-1",
      status: "active",
      detectedAt: "2026-12-15T00:00:00.000Z",
      priceCurrent: 26_500,
      imageHashes: ["phash-unique-9981"],
    });

    const evalResult = evaluatePhysicalUnitLink(older, relisted);
    expect(evalResult.relation).toBe("same_physical_unit_link");
    expect(evalResult.decision).toBe("link_physical_unit");
    expect(evalResult.linkKind).toBe("relist");
    expect(evalResult.reversible).toBe(true);
    expect(evalResult.shadowRecommended).toBe(true);
  });

  it("refuses to link two items when they only share official promo/stock images", () => {
    const left = makeListing({
      id: "promo-1",
      sourceKey: "mercari",
      sellerId: "seller-1",
      imageUrls: ["https://p-bandai.jp/img/official/csm-faiz-promo.jpg"],
      imageHashes: ["phash-official-001"],
    });
    const right = makeListing({
      id: "promo-2",
      sourceKey: "rakuma",
      sellerId: "seller-2",
      imageUrls: ["https://p-bandai.jp/img/official/csm-faiz-promo.jpg"],
      imageHashes: ["phash-official-001"],
    });

    const evalResult = evaluatePhysicalUnitLink(left, right);
    expect(evalResult.sameProductAllowed).toBe(true);
    expect(evalResult.samePhysicalUnit).toBe(false);
    expect(evalResult.decision).toBe("separate_physical_units");
    expect(evalResult.reasons.join(" ")).toContain("宣传图/官图");
  });

  it("keeps identical-title multi-unit listings as same Product but distinct physical units", () => {
    const itemA = makeListing({
      id: "multi-a",
      sourceKey: "surugaya",
      sellerId: "store-surugaya",
      sellerType: "store",
      titleRaw: "S.H.Figuarts 真骨彫製法 仮面ライダークウガ",
      productLine: "shf_shinkocchou",
    });
    const itemB = makeListing({
      id: "multi-b",
      sourceKey: "mercari",
      sellerId: "seller-individual-2",
      sellerType: "individual",
      titleRaw: "S.H.Figuarts 真骨彫製法 仮面ライダークウガ",
      productLine: "shf_shinkocchou",
    });

    const evalResult = evaluatePhysicalUnitLink(itemA, itemB);
    expect(evalResult.sameProductAllowed).toBe(true);
    expect(evalResult.samePhysicalUnit).toBe(false);
    expect(evalResult.decision).toBe("separate_physical_units");
  });

  it("blocks A-B-C version conflict chains (DX vs CSM, first vs reissue, SHF vs Shinkocchou)", () => {
    // A = DX, B = untagged ambiguous title, C = CSM
    const aDx = makeListing({
      id: "chain-a",
      titleRaw: "DX ファイズドライバー 仮面ライダー555",
      productLine: "dx",
    });
    const bUntagged = makeListing({
      id: "chain-b",
      titleRaw: "ファイズドライバー 仮面ライダー555",
      productLine: null,
    });
    const cCsm = makeListing({
      id: "chain-c",
      titleRaw: "CSM ファイズドライバー 仮面ライダー555",
      productLine: "csm",
    });

    const chainCheck = detectVersionConflictChain([aDx, bUntagged, cCsm]);
    expect(chainCheck.hasConflict).toBe(true);
    expect(chainCheck.safeToMergeCluster).toBe(false);
    expect(chainCheck.conflicts[0]?.kind).toBe("product_line_conflict");

    // First edition vs Reissue chain
    const first = makeListing({
      id: "ed-a",
      titleRaw: "S.H.Figuarts 真骨彫製法 クウガ 初版",
      productLine: "shf_shinkocchou",
      releaseEdition: "first",
    });
    const mid = makeListing({
      id: "ed-b",
      titleRaw: "S.H.Figuarts 真骨彫製法 クウガ",
      productLine: "shf_shinkocchou",
      releaseEdition: "unknown",
    });
    const reissue = makeListing({
      id: "ed-c",
      titleRaw: "S.H.Figuarts 真骨彫製法 クウガ 再販",
      productLine: "shf_shinkocchou",
      releaseEdition: "reissue",
    });

    const editionChain = detectVersionConflictChain([first, mid, reissue]);
    expect(editionChain.hasConflict).toBe(true);
    expect(editionChain.conflicts[0]?.kind).toBe("release_edition_conflict");
  });

  it("separates set/lot from single item using set_contains_component instead of merging prices", () => {
    const setLot = makeListing({
      id: "set-1",
      titleRaw: "DX ファイズドライバー カイザドライバー デルタドライバー 3点セット まとめ売り",
      productLine: "dx",
      saleStructure: "set_lot",
      quantityEst: 3,
      priceCurrent: 35_000,
    });
    const single = makeListing({
      id: "single-1",
      titleRaw: "DX ファイズドライバー",
      productLine: "dx",
      saleStructure: "single",
      quantityEst: 1,
      priceCurrent: 10_000,
    });

    const evalResult = evaluatePhysicalUnitLink(setLot, single);
    expect(evalResult.relation).toBe("set_contains_component");
    expect(evalResult.decision).toBe("set_contains_component");
    expect(evalResult.sameProductAllowed).toBe(false);
    expect(evalResult.samePhysicalUnit).toBe(false);
  });

  it("keeps same product with different condition or functionality as separate physical units", () => {
    const sealed = makeListing({
      id: "cond-sealed",
      conditionGrade: "new_sealed",
      imageHashes: ["phash-x"],
    });
    const used = makeListing({
      id: "cond-used",
      sourceKey: "rakuma",
      conditionGrade: "used",
      imageHashes: ["phash-x"],
    });

    const evalResult = evaluatePhysicalUnitLink(sealed, used);
    expect(evalResult.sameProductAllowed).toBe(true);
    expect(evalResult.samePhysicalUnit).toBe(false);
    expect(evalResult.decision).toBe("separate_physical_units");
    expect(evalResult.reasons.join(" ")).toContain("同品不同状态/成色");
  });

  it("supports neighbor rejection and deduplicates physical units without double-counting", () => {
    const query = makeListing({ id: "q-1" });
    const goodNeighbor = makeListing({ id: "n-1", sourceKey: "rakuma" });
    const rejectedNeighbor = makeListing({ id: "n-2", sourceKey: "yahoo_fleamarket" });

    const neighbors = recallProductNeighbors(query, [goodNeighbor, rejectedNeighbor], {
      rejectedNeighborIds: new Set(["n-2"]),
    });
    expect(neighbors.map((n) => n.id)).toEqual(["n-1"]);

    // Cross-platform same physical unit link (active, non-shadow) + independent 2nd unit
    const unit1Mercari = makeListing({ id: "u1-m", sourceKey: "mercari", priceCurrent: 28_000 });
    const unit1Rakuma = makeListing({ id: "u1-r", sourceKey: "rakuma", priceCurrent: 28_500 });
    const unit2Mercari = makeListing({ id: "u2-m", sourceKey: "mercari", priceCurrent: 30_000 });

    const activeLink: PhysicalUnitLinkRecord = {
      linkId: "link-1",
      groupId: "grp-1",
      primaryItemId: "u1-m",
      linkedItemId: "u1-r",
      linkKind: "cross_platform_same_unit",
      status: "active",
      reversible: true,
      shadowOnly: false,
      confidence: 0.92,
      evidence: ["实拍图一致"],
      createdAt: "2026-12-20T00:00:00.000Z",
      createdBy: "operator",
    };

    const deduped = deduplicatePhysicalUnitsForPricing(
      [unit1Mercari, unit1Rakuma, unit2Mercari],
      [activeLink],
    );
    expect(deduped.independentUnits).toHaveLength(2);
    expect(deduped.excludedDuplicates).toHaveLength(1);

    // Revoking the link restores both listings as independent price samples!
    const revokedLink: PhysicalUnitLinkRecord = {
      ...activeLink,
      status: "revoked",
      revokedAt: "2026-12-21T00:00:00.000Z",
      revokedBy: "operator",
      revokeReason: "different_serial",
    };
    const afterRevoke = deduplicatePhysicalUnitsForPricing(
      [unit1Mercari, unit1Rakuma, unit2Mercari],
      [revokedLink],
    );
    expect(afterRevoke.independentUnits).toHaveLength(3);
    expect(afterRevoke.excludedDuplicates).toHaveLength(0);

    // K19 switches default to enabled + shadow first
    const switches = entityLayeringConfigFromEnv({});
    expect(switches.enabled).toBe(true);
    expect(switches.shadowMode).toBe(true);
  });
});
